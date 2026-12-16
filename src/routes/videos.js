const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuid } = require('uuid');
const prisma = require('../db');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');
const { enqueueVideoProcessing } = require('../queue');
const tokenCrypto = require('../services/tokenCrypto');
const youtubeService = require('../services/youtubeService');
const tiktokService = require('../services/tiktokService');

const router = express.Router();

// Supprime un fichier sans planter si absent
function deleteFileSafe(filePath) {
  if (!filePath) return;
  try { fs.unlinkSync(filePath); } catch {}
}

const uploadDir = path.join(config.storageDir, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => cb(null, `${uuid()}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 500 * 1024 * 1024 }, // 500 Mo max par fichier
});

// Upload d'une vidéo source + lancement (sync ou async) du pipeline IA.
router.post('/videos', requireAuth, upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Fichier vidéo manquant (champ "video").' });

    const numClips = parseInt(req.body.numClips, 10) || 4;
    const targetLenSec = parseInt(req.body.targetLenSec, 10) || 30;

    const video = await prisma.video.create({
      data: { userId: req.userId, sourcePath: req.file.path, status: 'uploaded' },
    });

    // Ne bloque pas la réponse HTTP : le statut est à interroger via GET /videos/:id.
    enqueueVideoProcessing(video.id, { numClips, targetLenSec }).catch((e) =>
      console.error('Erreur pipeline vidéo', video.id, e)
    );

    res.status(202).json({ videoId: video.id, status: video.status });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

router.get('/videos/:id', requireAuth, async (req, res) => {
  const video = await prisma.video.findFirst({
    where: { id: req.params.id, userId: req.userId },
    include: { clips: true },
  });
  if (!video) return res.status(404).json({ error: 'Vidéo introuvable.' });
  res.json({ video });
});

router.get('/videos', requireAuth, async (req, res) => {
  const videos = await prisma.video.findMany({
    where: { userId: req.userId },
    include: { clips: true },
    orderBy: { createdAt: 'desc' },
  });
  res.json({ videos });
});

// ── Upload direct d'un short + programmation en une seule requête ──
// Le frontend envoie le fichier vidéo (déjà prêt, découpé dans le navigateur)
// avec le compte cible et la date. Aucun pipeline IA côté serveur nécessaire.
router.post('/shorts/schedule', requireAuth, upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Fichier vidéo manquant.' });
    const { socialAccountId, scheduledAt, title, hashtags, tiktokOptions, youtubeOptions } = req.body;
    if (!socialAccountId || !scheduledAt) {
      return res.status(400).json({ error: 'socialAccountId et scheduledAt sont requis.' });
    }

    console.log('[schedule] socialAccountId:', socialAccountId, '| req.userId:', req.userId);
    const account = await prisma.socialAccount.findFirst({
      where: { id: socialAccountId, userId: req.userId },
    });
    if (!account) {
      // Diagnostic : vérifier si le compte existe mais appartient à un autre userId
      const anyAccount = await prisma.socialAccount.findUnique({ where: { id: socialAccountId } });
      if (anyAccount) {
        console.error('[schedule] MISMATCH userId! Compte trouvé avec userId:', anyAccount.userId, '| JWT userId:', req.userId);
        return res.status(403).json({ error: 'Ce compte appartient à un autre utilisateur.' });
      }
      console.error('[schedule] Compte introuvable — id:', socialAccountId, 'n\'existe pas en DB');
      return res.status(404).json({ error: 'Compte introuvable.' });
    }

    // TikTok : réglages et consentement explicites exigés (Content Sharing Guidelines).
    let postOptions = null;
    if (account.provider === 'tiktok') {
      let parsed = null;
      try { parsed = tiktokOptions ? JSON.parse(tiktokOptions) : null; } catch {}
      const opts = tiktokService.sanitizePostOptions(parsed);
      if (!opts.privacyLevel) return res.status(400).json({ error: 'Choisissez la visibilité de la vidéo TikTok.' });
      if (!opts.consent) return res.status(400).json({ error: "Le consentement à la publication TikTok est requis." });
      if (opts.commercial && !opts.brandOrganic && !opts.brandContent) {
        return res.status(400).json({ error: 'Indiquez si le contenu promeut votre marque ou une marque tierce.' });
      }
      if (opts.brandContent && opts.privacyLevel === 'SELF_ONLY') {
        return res.status(400).json({ error: 'Un contenu de marque ne peut pas être privé.' });
      }
      postOptions = JSON.stringify(opts);
    } else if (account.provider === 'youtube') {
      // YouTube : visibilité, déclaration « made for kids » et consentement explicites.
      let parsed = null;
      try { parsed = youtubeOptions ? JSON.parse(youtubeOptions) : null; } catch {}
      const opts = youtubeService.sanitizeYouTubeOptions(parsed);
      if (!opts.privacyStatus) return res.status(400).json({ error: 'Choisissez la visibilité de la vidéo YouTube.' });
      if (opts.madeForKids === null) return res.status(400).json({ error: "Indiquez si la vidéo est destinée aux enfants (obligation YouTube)." });
      if (!opts.consent) return res.status(400).json({ error: 'Le consentement à la publication YouTube est requis.' });
      postOptions = JSON.stringify(opts);
    }

    // Créer un enregistrement Clip directement (sans passer par le pipeline IA)
    const clip = await prisma.clip.create({
      data: {
        videoId: null,   // explicitement null pour les shorts directs
        outputPath: req.file.path,
        title: title || 'Short ScaleVid',
        caption: hashtags || '#Shorts',
        startSec: 0,
        endSec: 0,
        viralScore: 0,
        status: 'ready',
      },
    });

    const post = await prisma.scheduledPost.create({
      data: {
        clipId: clip.id,
        socialAccountId: account.id,
        scheduledAt: new Date(scheduledAt),
        status: 'scheduled',
        options: postOptions,
      },
    });

    res.json({ ok: true, postId: post.id, scheduledAt: post.scheduledAt });
  } catch (e) {
    console.error('shorts/schedule error:', e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Statuts réels des publications programmées (le site s'en sert pour afficher
// « Publié » ou « Échec » d'après ce que YouTube/TikTok ont vraiment répondu).
router.get('/shorts/schedule/status', requireAuth, async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 100);
    if (!ids.length) return res.json({ posts: [] });
    const posts = await prisma.scheduledPost.findMany({
      where: { id: { in: ids }, socialAccount: { userId: req.userId } },
      select: { id: true, status: true, error: true, platformPostId: true },
    });
    res.json({ posts });
  } catch (e) {
    console.error('shorts/schedule/status error:', e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Suppression d'un post programmé
router.delete('/shorts/schedule/:id', requireAuth, async (req, res) => {
  try {
    const post = await prisma.scheduledPost.findFirst({
      where: { id: req.params.id, status: 'scheduled' },
      include: { socialAccount: { select: { userId: true } } },
    });
    if (!post || post.socialAccount.userId !== req.userId) {
      return res.status(404).json({ error: 'Post introuvable ou déjà publié.' });
    }
    await prisma.scheduledPost.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (e) {
    console.error('shorts/schedule DELETE error:', e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Modification d'un post programmé (titre, hashtags, date)
router.patch('/shorts/schedule/:id', requireAuth, async (req, res) => {
  try {
    const { title, hashtags, scheduledAt } = req.body;
    const post = await prisma.scheduledPost.findFirst({
      where: { id: req.params.id, status: 'scheduled' },
      include: { socialAccount: { select: { userId: true } }, clip: true },
    });
    if (!post || post.socialAccount.userId !== req.userId) {
      return res.status(404).json({ error: 'Post introuvable ou déjà publié.' });
    }
    // Mettre à jour le clip (titre + hashtags)
    await prisma.clip.update({
      where: { id: post.clipId },
      data: {
        ...(title    ? { title }           : {}),
        ...(hashtags ? { caption: hashtags } : {}),
      },
    });
    // Mettre à jour la date
    if (scheduledAt) {
      await prisma.scheduledPost.update({
        where: { id: req.params.id },
        data: { scheduledAt: new Date(scheduledAt) },
      });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('shorts/schedule PATCH error:', e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Programme la publication d'un clip prêt sur un compte connecté.
router.post('/clips/:id/schedule', requireAuth, async (req, res) => {
  const { socialAccountId, scheduledAt } = req.body;
  const clip = await prisma.clip.findFirst({
    where: { id: req.params.id, status: 'ready', video: { userId: req.userId } },
  });
  if (!clip) return res.status(404).json({ error: 'Clip introuvable ou pas encore prêt.' });

  const account = await prisma.socialAccount.findFirst({ where: { id: socialAccountId, userId: req.userId } });
  if (!account) return res.status(404).json({ error: 'Compte connecté introuvable.' });

  const post = await prisma.scheduledPost.create({
    data: { clipId: clip.id, socialAccountId: account.id, scheduledAt: new Date(scheduledAt) },
  });
  res.json({ post });
});

// Publication immédiate / déclenchée par le cron de planification (voir worker.js)
// pour un post programmé dont l'heure est atteinte.
// Suit l'état de traitement chez TikTok (en arrière-plan) : marque la publication
// en échec si TikTok la rejette ensuite.
function pollTikTokStatus(postId, accessToken, publishId, attempt = 0) {
  if (attempt >= 12) return;
  setTimeout(async () => {
    try {
      const st = await tiktokService.getPublishStatus(accessToken, publishId);
      console.log('[TikTok] statut publication', publishId, '→', st?.status);
      if (st?.status === 'FAILED') {
        await prisma.scheduledPost.update({
          where: { id: postId },
          data: { status: 'failed', error: 'TikTok a refusé la vidéo : ' + (st.fail_reason || 'raison inconnue') },
        });
      } else if (st?.status !== 'PUBLISH_COMPLETE') {
        pollTikTokStatus(postId, accessToken, publishId, attempt + 1);
      }
    } catch (e) {
      console.warn('[TikTok] suivi statut impossible:', e.message);
    }
  }, attempt === 0 ? 5000 : 10000);
}

async function publishScheduledPost(postId) {
  const post = await prisma.scheduledPost.findUnique({
    where: { id: postId },
    include: { clip: true, socialAccount: true },
  });
  if (!post || post.status !== 'scheduled') return;

  await prisma.scheduledPost.update({ where: { id: postId }, data: { status: 'publishing' } });

  try {
    const accessToken = tokenCrypto.decrypt(post.socialAccount.accessToken);
    // refreshToken peut être null (TikTok sandbox) — ne pas planter si absent
    const refreshToken = post.socialAccount.refreshToken
      ? tokenCrypto.decrypt(post.socialAccount.refreshToken)
      : null;
    let result;

    // Vérifier que le fichier existe encore (stockage éphémère Railway)
    if (!post.clip.outputPath || !fs.existsSync(post.clip.outputPath)) {
      throw new Error(`Fichier vidéo introuvable sur le serveur : ${post.clip.outputPath}. Reprogrammez la publication.`);
    }

    if (post.socialAccount.provider === 'youtube') {
      console.log('[Publish] Début upload YouTube, fichier:', post.clip.outputPath);
      result = await youtubeService.uploadVideo({
        accessToken,
        refreshToken,
        tokenExpiresAt: post.socialAccount.tokenExpiresAt,
        filePath: post.clip.outputPath,
        title: post.clip.title,
        description: post.clip.caption,
        options: (() => { try { return post.options ? JSON.parse(post.options) : null; } catch { return null; } })(),
      });
      console.log('[Publish] Upload réussi, videoId YouTube:', result.platformPostId);
    } else if (post.socialAccount.provider === 'tiktok') {
      console.log('[Publish] Début upload TikTok, fichier:', post.clip.outputPath);
      const { getValidAccessToken } = require('../services/tiktokAccess');
      const tiktokAccessToken = await getValidAccessToken(post.socialAccount);
      let tiktokOpts = null;
      try { tiktokOpts = post.options ? JSON.parse(post.options) : null; } catch {}
      if (!tiktokOpts || !tiktokOpts.consent) {
        throw new Error("Réglages TikTok manquants : reprogrammez cette publication depuis ScaleVid.");
      }
      const tiktokTitle = [post.clip.title, post.clip.caption].filter(Boolean).join(' ').trim();
      result = await tiktokService.uploadVideo({
        accessToken: tiktokAccessToken,
        filePath: post.clip.outputPath,
        title: tiktokTitle,
        options: tiktokOpts,
      });
      pollTikTokStatus(postId, tiktokAccessToken, result.platformPostId);
      console.log('[Publish] Upload TikTok réussi, publish_id:', result.platformPostId);
    } else {
      throw new Error('Plateforme inconnue : ' + post.socialAccount.provider);
    }

    await prisma.scheduledPost.update({
      where: { id: postId },
      data: { status: 'published', platformPostId: result.platformPostId },
    });

    // Supprimer le fichier vidéo local après publication — inutile de le garder
    deleteFileSafe(post.clip.outputPath);
    console.log('[Publish] Fichier supprimé du stockage:', post.clip.outputPath);
  } catch (e) {
    console.error('Échec publication', postId, e);
    await prisma.scheduledPost.update({
      where: { id: postId },
      data: { status: 'failed', error: String(e.message || e) },
    });
  }
}

module.exports = router;
module.exports.publishScheduledPost = publishScheduledPost;
