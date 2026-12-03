import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const VALID_ADMIN_SECRETS = [process.env.ADMIN_SECRET_KEY, process.env.ADMIN_PASSWORD].filter(Boolean);

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-secret');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const adminSecret = req.headers['x-admin-secret'];
  const authorized = typeof adminSecret === 'string' && VALID_ADMIN_SECRETS.some(s => safeEqual(adminSecret, s));
  if (!authorized) {
    return res.status(401).json({ error: 'UNAUTHORIZED: Hatalı Admin Şifresi' });
  }

  const { duration_days, max_devices, max_accounts } = req.body || {};
  const dDays = Number(duration_days);
  const mDev = Number(max_devices);
  const mAcc = Number(max_accounts);

  if (!Number.isInteger(dDays) || dDays <= 0 || dDays > 3650 ||
    !Number.isInteger(mDev) || mDev <= 0 || mDev > 100 ||
    !Number.isInteger(mAcc) || mAcc <= 0 || mAcc > 100) {
    return res.status(400).json({ error: 'Geçersiz parametreler (pozitif tam sayı olmalı).' });
  }

  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let key = 'ERVS';
  for (let i = 0; i < 3; i++) {
    key += '-';
    for (let j = 0; j < 4; j++) {
      key += chars[crypto.randomInt(chars.length)];
    }
  }

  const licenseData = {
    key: key,
    duration_days: dDays,
    max_devices: mDev,
    max_accounts: mAcc,
    accounts: [],
    devices: [],
    banned: false
  };

  const { error } = await supabase.from('licenses').insert(licenseData);
  if (error) {
    return res.status(500).json({ error: 'Veritabanı hatası', details: error.message });
  }

  return res.status(200).json({
    success: true,
    key: key,
    data: licenseData
  });
}