import jwt from 'jsonwebtoken';
import User from '../models/User.js';

const USER_CACHE_TTL_MS = 60 * 1000; // 60s TTL keeps DB hits near zero
const USER_CACHE_MAX_SIZE = 500;
const userCache = new Map();

export const invalidateUserCache = (userId) => {
  if (userId) userCache.delete(String(userId));
  else userCache.clear();
};

export function getJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET environment variable must be set in production.');
  }
  return 'darji_erp_dev_only_secret_key';
}

export const protect = async (req, res, next) => {
  let token;

  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    return res.status(401).json({ success: false, message: 'Access denied' });
  }

  try {
    const decoded = jwt.verify(token, getJwtSecret());
    if (!decoded || !decoded.id) {
      return res.status(401).json({ success: false, message: 'Access denied' });
    }

    const cacheKey = String(decoded.id);
    const cached = userCache.get(cacheKey);
    let user = null;

    if (cached && Date.now() < cached.expiresAt) {
      user = cached.user;
    } else {
      user = await User.findById(decoded.id).select('-passwordHash').lean();
      if (user && user.isActive !== false) {
        if (userCache.size >= USER_CACHE_MAX_SIZE) {
          const oldestKey = userCache.keys().next().value;
          userCache.delete(oldestKey);
        }
        userCache.set(cacheKey, { user, expiresAt: Date.now() + USER_CACHE_TTL_MS });
      }
    }

    if (!user || user.isActive === false) {
      userCache.delete(cacheKey);
      return res.status(401).json({ success: false, message: 'Access denied' });
    }

    req.user = user;
    req.shopId = user.shopId || user._id;
    next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Access denied' });
  }
};
