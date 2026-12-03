// Vercel Serverless Function: Fetch Steam Persona Names & Profile Avatars
// Multi-layer resilient pipeline (immune to Steam XML datacenter rate limits):
//   1) Supabase DB cache (`players.steam_name`, `players.steam_avatar` fresh < 6h)
//   2) Official Steam Web API (`STEAM_API_KEY` env var — 1 batch call for 100 players, never blocked!)
//   3) Steam MiniProfile JSON (`steamcommunity.com/miniprofile/<accountId>/json`) — works on private profiles
//   4) Steam Community XML (`?xml=1`) fallback
//   5) Persists fetched profiles back to Supabase & falls back to stale DB cache on rate-limit
//   6) NEVER CDN-caches empty `{}` responses!

import { createClient } from '@supabase/supabase-js';

const STEAM_ID64_BASE = 76561197960265728n;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const supabase = (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY)
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY)
  : null;

function decodeXmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .trim();
}

function extractXmlTag(xml, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i');
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1]) : '';
}

async function fetchViaSteamWebApi(ids, apiKey) {
  const url = `https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/?key=${encodeURIComponent(apiKey)}&steamids=${ids.join(',')}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) throw new Error(`Steam Web API HTTP ${resp.status}`);
    const data = await resp.json();
    const players = data?.response?.players || [];
    const profiles = {};
    for (const p of players) {
      if (!p.steamid) continue;
      profiles[String(p.steamid)] = {
        persona_name: p.personaname || '',
        avatar: p.avatar || '',
        avatar_medium: p.avatarmedium || p.avatar || '',
        profile_url: p.profileurl || `https://steamcommunity.com/profiles/${p.steamid}`
      };
    }
    return profiles;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOneMiniProfile(steamId) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  try {
    const accountId = BigInt(steamId) - STEAM_ID64_BASE;
    if (accountId <= 0n) return null;
    const resp = await fetch(`https://steamcommunity.com/miniprofile/${accountId.toString()}/json`, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      }
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const personaName = (data?.persona_name || '').trim();
    const rawAvatar = (data?.avatar_url || '').trim();
    if (!personaName && !rawAvatar) return null;
    const avatarMedium = rawAvatar.replace(/_full(\.[a-z]+)$/i, '_medium$1');
    return {
      persona_name: personaName,
      avatar: rawAvatar.replace(/_full(\.[a-z]+)$/i, '$1'),
      avatar_medium: avatarMedium || rawAvatar,
      profile_url: `https://steamcommunity.com/profiles/${steamId}`
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOneXmlProfile(steamId) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  try {
    const resp = await fetch(`https://steamcommunity.com/profiles/${steamId}/?xml=1`, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    if (!resp.ok) return null;
    const xml = await resp.text();
    const personaName = extractXmlTag(xml, 'steamID');
    const avatarIcon = extractXmlTag(xml, 'avatarIcon');
    const avatarMedium = extractXmlTag(xml, 'avatarMedium') || avatarIcon;
    if (!personaName && !avatarMedium) return null;
    return {
      persona_name: personaName,
      avatar: avatarIcon || avatarMedium,
      avatar_medium: avatarMedium || avatarIcon,
      profile_url: `https://steamcommunity.com/profiles/${steamId}`
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchViaCommunityFallback(ids) {
  const profiles = {};
  const CONCURRENCY = 4; // Gentle concurrency to avoid Steam 429 rate-limits
  for (let i = 0; i < ids.length; i += CONCURRENCY) {
    const batch = ids.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async (sid) => {
      let prof = await fetchOneMiniProfile(sid);
      if (!prof) prof = await fetchOneXmlProfile(sid);
      return [sid, prof];
    }));
    for (const [sid, prof] of results) {
      if (prof) profiles[sid] = prof;
    }
  }
  return profiles;
}

async function readSupabaseCache(ids) {
  const cached = {};
  if (!supabase || ids.length === 0) return cached;
  try {
    const { data, error } = await supabase
      .from('players')
      .select('steam_id, steam_name, steam_avatar, steam_profile_updated_at')
      .in('steam_id', ids);
    if (error || !Array.isArray(data)) return cached;
    for (const row of data) {
      if (!row.steam_id || (!row.steam_name && !row.steam_avatar)) continue;
      cached[String(row.steam_id)] = {
        persona_name: row.steam_name || '',
        avatar: row.steam_avatar || '',
        avatar_medium: row.steam_avatar || '',
        profile_url: `https://steamcommunity.com/profiles/${row.steam_id}`,
        _updated_at: Number(row.steam_profile_updated_at || 0)
      };
    }
  } catch {
    // Graceful no-op if optional columns aren't migrated yet
  }
  return cached;
}

async function persistToSupabaseCache(profiles) {
  if (!supabase) return;
  const entries = Object.entries(profiles);
  if (entries.length === 0) return;
  const now = Date.now();
  const CHUNK = 10;
  try {
    for (let i = 0; i < entries.length; i += CHUNK) {
      const slice = entries.slice(i, i + CHUNK);
      await Promise.all(slice.map(([sid, prof]) =>
        supabase
          .from('players')
          .update({
            steam_name: prof.persona_name || null,
            steam_avatar: prof.avatar_medium || prof.avatar || null,
            steam_profile_updated_at: now
          })
          .eq('steam_id', sid)
      ));
    }
  } catch {
    // Non-fatal
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const rawIds = (url.searchParams.get('ids') || '').trim();
    if (!rawIds) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ source: 'none', profiles: {} });
    }

    const ids = [...new Set(
      rawIds
        .split(',')
        .map(s => s.trim())
        .filter(s => /^\d{15,20}$/.test(s))
    )].slice(0, 100);

    if (ids.length === 0) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ source: 'none', profiles: {} });
    }

    const now = Date.now();
    const dbCache = await readSupabaseCache(ids);
    const finalProfiles = {};
    const staleOrMissing = [];

    for (const sid of ids) {
      const hit = dbCache[sid];
      if (hit && hit._updated_at > 0 && (now - hit._updated_at) < CACHE_TTL_MS) {
        const { _updated_at, ...clean } = hit;
        finalProfiles[sid] = clean;
      } else {
        staleOrMissing.push(sid);
      }
    }

    let source = 'supabase_cache';
    if (staleOrMissing.length > 0) {
      const apiKey = (process.env.STEAM_API_KEY || '').trim();
      let fresh = {};
      if (apiKey) {
        try {
          fresh = await fetchViaSteamWebApi(staleOrMissing, apiKey);
          source = 'web_api';
        } catch {
          fresh = await fetchViaCommunityFallback(staleOrMissing);
          source = 'miniprofile_fallback';
        }
      } else {
        fresh = await fetchViaCommunityFallback(staleOrMissing);
        source = 'miniprofile';
      }

      if (Object.keys(fresh).length > 0) {
        Object.assign(finalProfiles, fresh);
        await persistToSupabaseCache(fresh);
      }

      // Fall back to stale DB cache for any ID that Steam temporarily rate-limited
      let usedStaleFallback = false;
      for (const sid of staleOrMissing) {
        if (!finalProfiles[sid] && dbCache[sid]) {
          const { _updated_at, ...clean } = dbCache[sid];
          finalProfiles[sid] = clean;
          usedStaleFallback = true;
        }
      }

      const resolvedCount = Object.keys(finalProfiles).length;
      if (resolvedCount === 0) {
        res.setHeader('Cache-Control', 'no-store');
      } else if (usedStaleFallback || resolvedCount < ids.length) {
        res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
      } else {
        res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
      }
      return res.status(200).json({ source, profiles: finalProfiles });
    }

    const resolvedCount = Object.keys(finalProfiles).length;
    if (resolvedCount === 0) {
      res.setHeader('Cache-Control', 'no-store');
    } else if (resolvedCount < ids.length) {
      res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    } else {
      res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    }

    return res.status(200).json({ source, profiles: finalProfiles });
  } catch (err) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(500).json({ error: 'Steam profile fetch failed', details: err.message });
  }
}
