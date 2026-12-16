const express = require('express');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const { google } = require('googleapis');
const prisma = require('../db');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');
const tokenCrypto = require('../services/tokenCrypto');
const youtubeService = require('../services/youtubeService');
const tiktokService = require('../services/tiktokService');

const router = express.Router();

// On encode l'utilisateur courant dans le paramètre "state" de l'OAuth (signé,
// pas juste en clair) pour retrouver à qui appartient le callback, sans avoir
// besoin d'une session serveur classique.
function buildState(userId) {
  return jwt.sign({ uid: userId }, config.jwtSecret, { expiresIn: '15m' });
}
function readState(state) {
  const { uid } = jwt.verify(state, config.jwtSecret);
  return uid;
}
// Génère un JWT d'authentification classique pour l'utilisateur.
function signUserToken(user) {
  return jwt.sign({ sub: user.id, email: user.email }, config.jwtSecret, { expiresIn: '30d' });
}
// Pose le JWT dans un cookie httpOnly (pour les redirects navigateur).
function setAuthCookie(res, token) {
  res.cookie('scalevid_token', token, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
}

/* ---------------------- RECHERCHE DE CHAÎNES (publique) ---------------------- */

// Recherche une chaîne YouTube par nom ou @handle.
// Pas d'authentification requise : données publiques.
// CORS ouvert pour permettre l'appel depuis n'importe quel front (y compris GitHub Pages).
router.get('/search/youtube', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const q = (req.query.q || '').trim();
  if (q.length < 2) return res.json({ channels: [] });

  // — Avec YOUTUBE_API_KEY : vraie recherche par nom —
  if (config.google.apiKey) {
    try {
      const yt = google.youtube({ version: 'v3', auth: config.google.apiKey });
      const r = await yt.search.list({ part: ['snippet'], q, type: ['channel'], maxResults: 5 });
      const channels = (r.data.items || []).map(item => ({
        id: item.snippet.channelId,
        name: item.snippet.channelTitle,
        thumbnail: item.snippet.thumbnails?.default?.url || null,
      }));
      return res.json({ channels });
    } catch (e) {
      console.error('YouTube search error:', e.message);
      return res.json({ channels: [], error: 'Erreur YouTube API.' });
    }
  }

  // — Sans YOUTUBE_API_KEY : lookup par @handle via oEmbed (aucune clé requise) —
  const handle = q.startsWith('@') ? q : '@' + q.replace(/\s+/g, '');
  try {
    const oembedUrl = 'https://www.youtube.com/oembed?format=json&url=' +
      encodeURIComponent('https://www.youtube.com/' + handle);
    const r = await axios.get(oembedUrl, { timeout: 6000 });
    return res.json({
      channels: [{ id: null, name: r.data.author_name, thumbnail: r.data.thumbnail_url || null, handle }],
      hint: 'no_api_key', // indique au front qu'on est en mode @handle uniquement
    });
  } catch {
    return res.json({ channels: [], hint: 'no_api_key' });
  }
});

/* ----------- HELPER : vérification limite de comptes par plan ----------- */

const PLAN_LIMITS = { creator: 1, creator_pro: 2, agency: 4 };

async function checkAccountSlot(userId, redirectBase) {
  // Mode test : désactive complètement la limite
  if (process.env.DISABLE_SLOT_LIMIT === 'true') return null;

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return null;

  // L'admin a toujours accès illimité (comparaison insensible à la casse)
  const adminEmail = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
  if (adminEmail && user.email.toLowerCase().trim() === adminEmail) return null;

  const limit = PLAN_LIMITS[user.plan] ?? user.accountSlots ?? 1;
  const count = await prisma.socialAccount.count({ where: { userId } });
  if (count >= limit) {
    return `${redirectBase}/onair-standalone.html?connect=error&msg=limit_reached`;
  }
  return null; // pas de problème
}

/* ------------------------------- YOUTUBE ------------------------------- */

// Démarre le flux : le front redirige le navigateur vers cette route,
// qui redirige elle-même vers Google.
router.get('/auth/youtube', requireAuth, (req, res) => {
  const url = youtubeService.getAuthUrl(buildState(req.userId));
  res.redirect(url);
});

// Callback appelé par Google après que l'utilisateur a autorisé l'accès.
router.get('/auth/youtube/callback', async (req, res) => {
  try {
    const { code, state, error } = req.query;
    if (error) return res.redirect(`${config.frontendUrl}/onair-standalone.html?connect=error`);

    const userId = readState(state);

    // Vérifier la limite de comptes AVANT de stocker
    const limitError = await checkAccountSlot(userId, config.frontendUrl);
    if (limitError) return res.redirect(limitError);

    const tokens = await youtubeService.exchangeCodeForTokens(code);
    const channel = await youtubeService.getChannelInfo(tokens.access_token, tokens.refresh_token);

    await prisma.socialAccount.upsert({
      where: { provider_externalId: { provider: 'youtube', externalId: channel.externalId } },
      update: {
        userId,
        handle: channel.handle,
        accessToken: tokenCrypto.encrypt(tokens.access_token),
        refreshToken: tokenCrypto.encrypt(tokens.refresh_token),
        tokenExpiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
      },
      create: {
        userId,
        provider: 'youtube',
        externalId: channel.externalId,
        handle: channel.handle,
        accessToken: tokenCrypto.encrypt(tokens.access_token),
        refreshToken: tokenCrypto.encrypt(tokens.refresh_token),
        tokenExpiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
      },
    });

    const user = await prisma.user.findUnique({ where: { id: userId } });
    const authToken = signUserToken(user);
    setAuthCookie(res, authToken);
    res.redirect(`${config.frontendUrl}/onair-standalone.html?connect=youtube_ok&bt=${authToken}`);
  } catch (e) {
    console.error('YouTube OAuth callback error:', e);
    res.redirect(`${config.frontendUrl}/onair-standalone.html?connect=error`);
  }
});

/* -------------------------------- TIKTOK -------------------------------- */

// Démarre le flux OAuth pour l'utilisateur AUTHENTIFIÉ (jeton Bearer ou cookie).
// Sécurité : l'identité vient du jeton, jamais d'un email envoyé par le navigateur —
// sinon n'importe qui pouvait rattacher un compte social (et récupérer une session)
// à l'adresse email d'un autre utilisateur.
router.post('/auth/tiktok-start', requireAuth, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.userId } });
    if (!user) return res.status(401).json({ error: 'Session invalide. Reconnectez-vous.' });
    const url = tiktokService.getAuthUrl(buildState(user.id));
    res.json({ url });
  } catch (e) {
    console.error('/auth/tiktok-start error:', e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Même chose pour YouTube
router.post('/auth/youtube-start', requireAuth, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.userId } });
    if (!user) return res.status(401).json({ error: 'Session invalide. Reconnectez-vous.' });
    const url = youtubeService.getAuthUrl(buildState(user.id));
    res.json({ url });
  } catch (e) {
    console.error('/auth/youtube-start error:', e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

router.get('/auth/tiktok', requireAuth, (req, res) => {
  const url = tiktokService.getAuthUrl(buildState(req.userId));
  res.redirect(url);
});

router.get('/auth/tiktok/callback', async (req, res) => {
  // URL de base : toujours l'URL de ce backend (qui sert aussi le frontend)
  const base = config.appBaseUrl || config.frontendUrl;
  try {
    const { code, state, error } = req.query;
    if (error) {
      console.error('TikTok callback — erreur TikTok:', error);
      return res.redirect(`${base}/onair-standalone.html?connect=error`);
    }

    const userId = readState(state);

    // Vérifier la limite de comptes AVANT de stocker
    const base2 = config.appBaseUrl || config.frontendUrl;
    const limitError2 = await checkAccountSlot(userId, base2);
    if (limitError2) return res.redirect(limitError2);

    const tokens = await tiktokService.exchangeCodeForTokens(code);
    const profile = await tiktokService.getUserInfo(tokens.access_token);

    await prisma.socialAccount.upsert({
      where: { provider_externalId: { provider: 'tiktok', externalId: profile.externalId } },
      update: {
        userId,
        handle: profile.handle,
        accessToken: tokenCrypto.encrypt(tokens.access_token),
        refreshToken: tokens.refresh_token ? tokenCrypto.encrypt(tokens.refresh_token) : null,
        tokenExpiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null,
      },
      create: {
        userId,
        provider: 'tiktok',
        externalId: profile.externalId,
        handle: profile.handle,
        accessToken: tokenCrypto.encrypt(tokens.access_token),
        refreshToken: tokens.refresh_token ? tokenCrypto.encrypt(tokens.refresh_token) : null,
        tokenExpiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null,
      },
    });

    // Signer un JWT pour l'utilisateur et le passer au frontend via l'URL
    // (le frontend le stocke en localStorage pour les prochains appels).
    const user = await prisma.user.findUnique({ where: { id: userId } });
    const authToken = signUserToken(user);
    setAuthCookie(res, authToken);
    res.redirect(`${base}/onair-standalone.html?connect=tiktok_ok&bt=${authToken}`);
  } catch (e) {
    console.error('TikTok OAuth callback error:', e.message);
    res.redirect(`${base}/onair-standalone.html?connect=error&msg=${encodeURIComponent(e.message)}`);
  }
});

/* ------------------------------- COMMUN ------------------------------- */

// Infos du créateur TikTok (pseudo, options de confidentialité, interactions autorisées…)
// exigées par TikTok pour afficher la page « Publier sur TikTok ».
router.get('/accounts/:id/tiktok-creator-info', requireAuth, async (req, res) => {
  try {
    const account = await prisma.socialAccount.findFirst({
      where: { id: req.params.id, userId: req.userId, provider: 'tiktok' },
    });
    if (!account) return res.status(404).json({ error: 'Compte TikTok introuvable.' });
    const { getValidAccessToken } = require('../services/tiktokAccess');
    const accessToken = await getValidAccessToken(account);
    const info = await tiktokService.queryCreatorInfo(accessToken);
    res.json({ info });
  } catch (e) {
    console.error('tiktok-creator-info error:', e.message);
    res.status(502).json({ error: e.message || 'Impossible de contacter TikTok.' });
  }
});

router.get('/accounts', requireAuth, async (req, res) => {
  const accounts = await prisma.socialAccount.findMany({
    where: { userId: req.userId },
    select: { id: true, provider: true, handle: true, createdAt: true },
  });
  res.json({ accounts });
});

router.delete('/accounts/:id', requireAuth, async (req, res) => {
  try {
    // Supprimer d'abord les posts programmés liés (contrainte FK)
    await prisma.scheduledPost.deleteMany({ where: { socialAccountId: req.params.id } });
    await prisma.socialAccount.deleteMany({ where: { id: req.params.id, userId: req.userId } });
    res.json({ ok: true });
  } catch (e) {
    console.error('Erreur suppression compte:', e);
    res.status(500).json({ error: 'Erreur lors de la suppression.' });
  }
});

module.exports = router;
