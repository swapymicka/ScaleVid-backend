const axios = require('axios');
const fs = require('fs');
const config = require('../config');

const AUTH_BASE = 'https://www.tiktok.com/v2/auth/authorize/';
const TOKEN_URL = 'https://open.tiktokapis.com/v2/oauth/token/';
const USERINFO_URL = 'https://open.tiktokapis.com/v2/user/info/';
const POST_INIT_URL = 'https://open.tiktokapis.com/v2/post/publish/video/init/';
const CREATOR_INFO_URL = 'https://open.tiktokapis.com/v2/post/publish/creator_info/query/';
const POST_STATUS_URL = 'https://open.tiktokapis.com/v2/post/publish/status/fetch/';

const SCOPES = ['user.info.basic', 'video.publish'];

// Étape 1 : URL d'autorisation TikTok (Login Kit).
function getAuthUrl(state) {
  const params = new URLSearchParams({
    client_key: config.tiktok.clientKey,
    response_type: 'code',
    scope: SCOPES.join(','),
    redirect_uri: config.tiktok.redirectUri,
    state,
    // Affiche toujours l'écran d'autorisation TikTok (choix du compte, permissions),
    // même si l'utilisateur a déjà autorisé l'application.
    disable_auto_auth: '1',
  });
  return `${AUTH_BASE}?${params.toString()}`;
}

// Étape 2 : échange le code contre un access_token + refresh_token.
async function exchangeCodeForTokens(code) {
  console.log('[TikTok] token exchange — client_key:', config.tiktok.clientKey, '| redirect_uri:', config.tiktok.redirectUri, '| code (5 premiers chars):', code?.slice(0, 5));
  const params = new URLSearchParams({
    client_key: config.tiktok.clientKey,
    client_secret: config.tiktok.clientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: config.tiktok.redirectUri,
  });
  const res = await axios.post(TOKEN_URL, params, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  console.log('[TikTok] token response — scope:', res.data.scope, '| erreur:', res.data.error || 'aucune');
  // TikTok peut renvoyer une erreur JSON sans code HTTP d'erreur
  if (res.data.error) {
    throw new Error(`TikTok token error: ${res.data.error} — ${res.data.error_description || JSON.stringify(res.data)}`);
  }
  // res.data = { access_token, refresh_token, expires_in, open_id, scope, ... }
  return res.data;
}

async function getUserInfo(accessToken) {
  const res = await axios.get(USERINFO_URL, {
    params: { fields: 'open_id,display_name' },
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = res.data?.data?.user;
  if (!data) throw new Error("Impossible de récupérer le profil TikTok.");
  return { externalId: data.open_id, handle: data.display_name };
}

// Upload réel d'une vidéo via la Content Posting API (Direct Post).
// IMPORTANT : TikTok exige que ton app passe par une revue ("App Review")
// avant d'autoriser le mode "Direct Post" sur de vrais comptes utilisateurs.
// Tant que l'app n'est pas validée, seul le mode "draft" (l'utilisateur doit
// finaliser la publication dans l'app TikTok) est disponible.
// Infos du créateur (obligatoire avant d'afficher la page « Publier sur TikTok »).
async function queryCreatorInfo(accessToken) {
  try {
    const res = await axios.post(CREATOR_INFO_URL, {}, {
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' },
    });
    const d = res.data?.data;
    if (!d) throw new Error('Réponse TikTok invalide.');
    return {
      username: d.creator_username || null,
      nickname: d.creator_nickname || null,
      avatarUrl: d.creator_avatar_url || null,
      privacyLevelOptions: d.privacy_level_options || [],
      commentDisabled: !!d.comment_disabled,
      duetDisabled: !!d.duet_disabled,
      stitchDisabled: !!d.stitch_disabled,
      maxVideoPostDurationSec: d.max_video_post_duration_sec || null,
    };
  } catch (e) {
    const code = e.response?.data?.error?.code;
    const err = new Error(code === 'spam_risk_too_many_posts' || code === 'reached_active_user_cap'
      ? 'TikTok ne permet pas de publier pour le moment. Réessayez plus tard.'
      : (code === 'access_token_invalid' || code === 'scope_not_authorized')
        ? 'Connexion TikTok expirée ou incomplète : reconnectez votre compte TikTok.'
        : (e.message || 'Impossible de lire les informations du compte TikTok.'));
    err.tiktokCode = code;
    throw err;
  }
}

// Réglages de publication autorisés côté serveur (validation stricte).
const PRIVACY_LEVELS = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'];
function sanitizePostOptions(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const privacy = PRIVACY_LEVELS.includes(o.privacyLevel) ? o.privacyLevel : null;
  const brandContent = !!o.brandContent;
  const brandOrganic = !!o.brandOrganic;
  return {
    privacyLevel: privacy,
    allowComment: !!o.allowComment,
    allowDuet: !!o.allowDuet,
    allowStitch: !!o.allowStitch,
    commercial: !!o.commercial,
    brandOrganic: o.commercial ? brandOrganic : false,
    brandContent: o.commercial ? brandContent : false,
    consent: o.consent === true,
  };
}

async function uploadVideo({ accessToken, filePath, title, options }) {
  const stat = fs.statSync(filePath);

  // 1) Initialiser l'upload : on déclare la taille du fichier, TikTok renvoie
  //    une URL d'upload + un publish_id.
  let initRes;
  try {
    initRes = await axios.post(
      POST_INIT_URL,
      {
        post_info: {
          title: String(title || '').slice(0, 2200),
          // Choisi explicitement par l'utilisateur (aucune valeur par défaut). Repli privé par sécurité.
          privacy_level: options?.privacyLevel || 'SELF_ONLY',
          disable_comment: !options?.allowComment,
          disable_duet: !options?.allowDuet,
          disable_stitch: !options?.allowStitch,
          brand_content_toggle: !!options?.brandContent,
          brand_organic_toggle: !!options?.brandOrganic,
        },
        source_info: {
          source: 'FILE_UPLOAD',
          video_size: stat.size,
          chunk_size: stat.size,
          total_chunk_count: 1,
        },
      },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
  } catch (initErr) {
    const status = initErr.response?.status;
    const tiktokBody = initErr.response?.data;
    console.error('[TikTok] ERREUR init upload — HTTP', status, '| body complet:', JSON.stringify(tiktokBody));
    const code = tiktokBody?.error?.code;
    if (code === 'unaudited_client_can_only_post_to_private_accounts') {
      throw new Error("TikTok n'autorise pas encore la publication automatique sur un compte public (l'application ScaleVid est en cours de validation par TikTok). Passez temporairement votre compte TikTok en privé pour tester, ou publiez manuellement ce short.");
    }
    if (code === 'access_token_invalid' || code === 'scope_not_authorized') {
      throw new Error('Connexion TikTok expirée ou incomplète : déconnectez puis reconnectez votre compte TikTok.');
    }
    throw new Error(`TikTok init HTTP ${status}: ${JSON.stringify(tiktokBody)}`);
  }

  if (!initRes.data?.data?.publish_id) {
    console.error('[TikTok] Réponse init inattendue:', JSON.stringify(initRes.data));
    throw new Error(`TikTok init réponse invalide: ${JSON.stringify(initRes.data)}`);
  }

  const { publish_id, upload_url } = initRes.data.data;

  // 2) Envoyer les octets de la vidéo vers l'URL d'upload fournie.
  //    TikTok exige un Content-Length explicite (pas de transfert « chunked »),
  //    sinon l'URL d'upload répond 404.
  try {
    await axios.put(upload_url, fs.createReadStream(filePath), {
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': stat.size,
        'Content-Range': `bytes 0-${stat.size - 1}/${stat.size}`,
      },
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      timeout: 5 * 60 * 1000,
    });
  } catch (putErr) {
    // Message court : l'URL d'upload contient un jeton, on ne logge pas l'objet d'erreur complet.
    console.error('[TikTok] ERREUR upload vidéo — HTTP', putErr.response?.status, '|', putErr.message);
    throw new Error(`TikTok upload HTTP ${putErr.response?.status || 'réseau'} : l'envoi du fichier vidéo a échoué.`);
  }

  return { platformPostId: publish_id };
}

async function getPublishStatus(accessToken, publishId) {
  const res = await axios.post(
    POST_STATUS_URL,
    { publish_id: publishId },
    { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
  );
  return res.data.data; // { status: "PROCESSING_DOWNLOAD" | "PUBLISH_COMPLETE" | "FAILED", ... }
}

// Rafraîchit l'access_token TikTok à partir du refresh_token.
async function refreshAccessToken(refreshToken) {
  const params = new URLSearchParams({
    client_key: config.tiktok.clientKey,
    client_secret: config.tiktok.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  const res = await axios.post(TOKEN_URL, params, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  if (res.data.error) {
    throw new Error(`TikTok refresh error: ${res.data.error} — ${res.data.error_description || ''}`);
  }
  return res.data; // { access_token, refresh_token, expires_in, ... }
}

module.exports = { getAuthUrl, exchangeCodeForTokens, getUserInfo, uploadVideo, getPublishStatus, refreshAccessToken, queryCreatorInfo, sanitizePostOptions, PRIVACY_LEVELS };
