import { NextFunction, Request, Response } from 'express';
import { getUserById } from '../db/repository.ts';
import { verifyCsrfToken, verifySessionToken } from '../lib/security.ts';

export type AppUserRole = 'super_admin' | 'guru' | 'siswa';

export interface AuthenticatedUser {
  id: number;
  uid: string;
  username: string;
  name: string;
  email: string | null;
  role: AppUserRole;
  className: string;
}

export interface AuthRequest extends Request {
  authUser?: AuthenticatedUser;
}

export const requireAuth = (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res
      .status(401)
      .json({ error: 'Sesi tidak ditemukan. Silakan masuk kembali.' });
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return res.status(401).json({ error: 'Token otentikasi kosong.' });
  }

  try {
    const payload = verifySessionToken(token);
    if (!payload) {
      return res
        .status(401)
        .json({ error: 'Sesi telah kedaluwarsa. Silakan masuk kembali.' });
    }

    const user = getUserById(payload.userId);
    if (!user) {
      return res
        .status(401)
        .json({ error: 'Akun pengguna tidak ditemukan.' });
    }

    req.authUser = {
      id: user.id,
      uid: user.uid,
      username: user.username,
      name: user.name,
      email: user.email,
      role: user.role,
      className: user.className,
    };
    return next();
  } catch (error) {
    console.error('Auth verification error:', error);
    return res
      .status(401)
      .json({ error: 'Token tidak valid atau sesi telah berakhir.' });
  }
};

export const requireRole = (...allowedRoles: AppUserRole[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      return res.status(401).json({ error: 'Otentikasi diperlukan.' });
    }
    if (!allowedRoles.includes(req.authUser.role)) {
      return res.status(403).json({
        error:
          'Akses ditolak. Peran akun Anda tidak diizinkan mengakses halaman ini.',
      });
    }
    return next();
  };
};

export const requireCsrf = (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return next();
  }
  if (!req.authUser) {
    return res.status(401).json({ error: 'Otentikasi diperlukan.' });
  }
  const csrfHeader = req.headers['x-csrf-token'];
  const token = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
  if (!verifyCsrfToken(token, req.authUser.uid)) {
    return res.status(403).json({
      error:
        'Token keamanan CSRF tidak valid atau kedaluwarsa. Muat ulang sesi Anda.',
    });
  }
  return next();
};
