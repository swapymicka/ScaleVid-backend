// Retourne un access_token TikTok valide pour un SocialAccount (rafraîchit si nécessaire).
const prisma = require('../db');
const tokenCrypto = require('./tokenCrypto');
const tiktokService = require('./tiktokService');

async function getValidAccessToken(account) {
  const accessToken = tokenCrypto.decrypt(account.accessToken);
  const exp = account.tokenExpiresAt ? new Date(account.tokenExpiresAt).getTime() : 0;
  if (exp && exp - Date.now() > 5 * 60 * 1000) return accessToken; // encore valide

  if (!account.refreshToken) return accessToken;
  try {
    const refreshToken = tokenCrypto.decrypt(account.refreshToken);
    const r = await tiktokService.refreshAccessToken(refreshToken);
    await prisma.socialAccount.update({
      where: { id: account.id },
      data: {
        accessToken: tokenCrypto.encrypt(r.access_token),
        refreshToken: r.refresh_token ? tokenCrypto.encrypt(r.refresh_token) : undefined,
        tokenExpiresAt: r.expires_in ? new Date(Date.now() + r.expires_in * 1000) : undefined,
      },
    });
    return r.access_token;
  } catch (e) {
    console.warn('[TikTok] rafraîchissement impossible:', e.message);
    return accessToken; // dernier essai avec le jeton actuel
  }
}

module.exports = { getValidAccessToken };
