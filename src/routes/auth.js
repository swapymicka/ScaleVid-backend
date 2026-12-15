const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const prisma = require('../db');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');
const { sendWelcomeEmail, sendLoginEmail } = require('../services/emailService');

const router = express.Router();

// Mots de passe "placeholder" posés par le flux OAuth ou le webhook Stripe pour
// un utilisateur créé avant son inscription. Un tel compte peut être "réclamé".
const PLACEHOLDER_HASHES = ['oauth-only', 'stripe-purchase'];

const normEmail = (e) => String(e || '').toLowerCase().trim();
const cleanName = (n) => String(n || '').replace(/[<>]/g, '').trim().slice(0, 80);

function signToken(user) {
  return jwt.sign({ sub: user.id, email: user.email }, config.jwtSecret, { expiresIn: '30d' });
}

// On pose aussi le token dans un cookie httpOnly : c'est ce qui permet au
// navigateur de rester authentifié quand on le redirige vers GET /auth/youtube
// (une redirection de navigateur ne peut pas porter un header Authorization).
const COOKIE_OPTS = { httpOnly: true, sameSite: 'lax' };
function setAuthCookie(res, token) {
  res.cookie('scalevid_token', token, { ...COOKIE_OPTS, maxAge: 30 * 24 * 60 * 60 * 1000 });
}

function isAdminEmail(email) {
  const admin = normEmail(process.env.ADMIN_EMAIL);
  return !!admin && normEmail(email) === admin;
}

// Vue "publique" de l'utilisateur renvoyée au front.
function publicUser(user) {
  const admin = isAdminEmail(user.email);
  const paid = !!user.stripeCustomerId && user.plan !== 'free';
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    plan: admin ? 'agency' : user.plan,
    period: admin ? 'annual' : user.period,
    accountSlots: admin ? 4 : user.accountSlots,
    // "subscribed" = a réellement payé (Stripe) ou est admin. Le plan par défaut
    // "creator" en base ne signifie PAS qu'il y a un abonnement.
    subscribed: admin || paid,
  };
}

router.post('/signup', async (req, res) => {
  try {
    const { password } = req.body;
    const name = cleanName(req.body.name);
    const email = normEmail(req.body.email);
    if (!name || !email || !password || password.length < 6) {
      return res.status(400).json({ error: 'Nom, email et mot de passe (6+ caractères) requis.' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const existing = await prisma.user.findUnique({ where: { email } });

    let user;
    let isNew = false;
    if (existing) {
      // Compte pré-créé (paiement Stripe avant inscription, ou flux OAuth) : on le réclame
      // en conservant son plan. Sinon, l'email est déjà pris.
      if (!PLACEHOLDER_HASHES.includes(existing.passwordHash)) {
        return res.status(409).json({ error: 'Un compte existe déjà avec cet email.' });
      }
      user = await prisma.user.update({ where: { id: existing.id }, data: { name, passwordHash } });
    } else {
      user = await prisma.user.create({ data: { name, email, passwordHash } });
      isNew = true;
    }

    const token = signToken(user);
    setAuthCookie(res, token);

    // Email de bienvenue envoyé en arrière-plan : on ne fait pas attendre la
    // réponse de l'inscription et un échec d'envoi ne doit jamais bloquer l'utilisateur.
    sendWelcomeEmail(user).catch((e) => console.error('[email] échec envoi email de bienvenue:', e.message));
    if (!isNew) console.log('[auth] compte pré-existant réclamé :', email);

    res.json({ token, user: publicUser(user) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

router.post('/login', async (req, res) => {
  try {
    const { password } = req.body;
    const email = normEmail(req.body.email);
    if (!email || !password) return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
    // Essaie l'email normalisé, puis tel que saisi (anciens comptes avec majuscules).
    let user = await prisma.user.findUnique({ where: { email } });
    if (!user && req.body.email && req.body.email !== email) {
      user = await prisma.user.findUnique({ where: { email: req.body.email } });
    }
    if (!user) return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
    const token = signToken(user);
    setAuthCookie(res, token);

    // Alerte de connexion en arrière-plan (n'attend pas, ne bloque jamais la connexion).
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    sendLoginEmail(user, { ip, userAgent: req.headers['user-agent'] })
      .catch((e) => console.error('[email] échec alerte de connexion:', e.message));

    res.json({ token, user: publicUser(user) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Renouvelle le token JWT à partir du cookie httpOnly.
// Utilisé par le frontend quand sv_backend_token est absent de localStorage
// (ex : nouvelle session navigateur après un OAuth redirect).
router.get('/refresh', async (req, res) => {
  try {
    const token = req.cookies?.scalevid_token;
    if (!token) return res.status(401).json({ error: 'Aucun cookie de session.' });
    const payload = jwt.verify(token, config.jwtSecret);
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user) return res.status(401).json({ error: 'Utilisateur introuvable.' });
    const newToken = signToken(user);
    setAuthCookie(res, newToken);
    res.json({ token: newToken });
  } catch (e) {
    res.status(401).json({ error: 'Session expirée ou invalide.' });
  }
});

// Qui suis-je ? Sert au front à vérifier que le jeton correspond bien à la
// session affichée, et à récupérer le plan réel (payé via Stripe).
router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.userId } });
    if (!user) return res.status(401).json({ error: 'Utilisateur introuvable.' });
    res.json(publicUser(user));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Déconnexion : efface le cookie de session.
router.post('/logout', (_req, res) => {
  res.clearCookie('scalevid_token', COOKIE_OPTS);
  res.json({ ok: true });
});

// Modifier son nom.
router.patch('/profile', requireAuth, async (req, res) => {
  try {
    const name = cleanName(req.body.name);
    if (name.length < 1) {
      return res.status(400).json({ error: 'Le nom doit contenir entre 1 et 80 caractères.' });
    }
    const user = await prisma.user.update({ where: { id: req.userId }, data: { name } });
    res.json({ user: publicUser(user) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Changer son mot de passe.
router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({ error: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' });
    }
    const user = await prisma.user.findUnique({ where: { id: req.userId } });
    if (!user) return res.status(401).json({ error: 'Utilisateur introuvable.' });
    if (!PLACEHOLDER_HASHES.includes(user.passwordHash)) {
      const ok = await bcrypt.compare(String(currentPassword || ''), user.passwordHash);
      if (!ok) return res.status(403).json({ error: 'Mot de passe actuel incorrect.' });
    }
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash } });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

module.exports = router;
