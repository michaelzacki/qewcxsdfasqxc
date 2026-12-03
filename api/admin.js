import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

async function fetchAllPaginated(table, selectCols = '*', orderCol = null, ascending = false) {
  const all = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    let q = supabase.from(table).select(selectCols);
    if (orderCol) q = q.order(orderCol, { ascending });
    const { data, error } = await q.range(from, from + PAGE - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < PAGE) break;
  }
  return all;
}

const ALLOWED_PLAYER_FIELDS = new Set([
  'name', 'kills', 'deaths', 'assists', 'damage_dealt', 'damage_taken',
  'phantom_hits', 'sessions', 'mmr', 'rank', 'level', 'is_mod_user',
  'coins', 'active_effect', 'active_badge', 'gank_slayer_progress',
  'permanent_rewards', 'inventory', 'pending_items'
]);

const ALLOWED_SEASON_FIELDS = new Set(['start_time', 'end_time', 'status']);

function pickAllowed(obj, allowedSet) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (allowedSet.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-secret');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const adminSecret = req.headers['x-admin-secret'];
  if (!ADMIN_PASSWORD || !safeEqual(String(adminSecret || ''), ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'UNAUTHORIZED: Invalid Admin Password' });
  }

  const { action, payload = {} } = req.body || {};
  if (!action) return res.status(400).json({ error: 'No action provided' });

  try {
    if (action === 'get_config') {
      return res.status(200).json({
        supabase_url: process.env.SUPABASE_URL,
        supabase_anon_key: process.env.SUPABASE_ANON_KEY
      });
    }

    if (action === 'get_live_players') {
      const twoMinsAgo = Date.now() - (2 * 60 * 1000);
      const { data: players, error } = await supabase.from('players')
        .select('*')
        .gt('last_request_time', twoMinsAgo)
        .not('telemetry', 'is', null);
      if (error) throw error;
      return res.status(200).json(players || []);
    }

    if (action === 'get_killfeed') {
      const { data: kills, error } = await supabase.from('kill_feed').select('*').order('created_at', { ascending: false }).limit(50);
      if (error) throw error;
      return res.status(200).json(kills || []);
    }

    if (action === 'get_players') {
      const players = await fetchAllPaginated('players', '*', 'mmr', false);
      return res.status(200).json(players);
    }

    if (action === 'update_player') {
      const { steam_id, data } = payload || {};
      if (!steam_id || !data) return res.status(400).json({ error: 'Missing steam_id or data' });
      const clean = pickAllowed(data, ALLOWED_PLAYER_FIELDS);
      if (Object.keys(clean).length === 0) return res.status(400).json({ error: 'No valid updatable fields provided' });

      const { error } = await supabase.from('players').update(clean).eq('steam_id', String(steam_id));
      if (error) return res.status(500).json({ error: 'Failed to update player', details: error.message });
      return res.status(200).json({ success: true });
    }

    if (action === 'delete_player') {
      const { steam_id } = payload || {};
      if (!steam_id) return res.status(400).json({ error: 'Missing steam_id' });
      const { error } = await supabase.from('players').delete().eq('steam_id', String(steam_id));
      if (error) return res.status(500).json({ error: 'Failed to delete player', details: error.message });
      return res.status(200).json({ success: true });
    }

    if (action === 'give_item') {
      const { steam_id, item } = payload || {};
      if (!steam_id || !item || item.id === undefined) {
        return res.status(400).json({ error: 'Missing steam_id or item' });
      }
      const { data: player, error: fetchErr } = await supabase
        .from('players')
        .select('pending_items')
        .eq('steam_id', String(steam_id))
        .single();
      if (fetchErr || !player) {
        return res.status(404).json({ error: 'Player not found' });
      }
      const pending = Array.isArray(player.pending_items) ? [...player.pending_items] : [];
      pending.push(item);
      const { error: updErr } = await supabase
        .from('players')
        .update({ pending_items: pending })
        .eq('steam_id', String(steam_id));
      if (updErr) {
        return res.status(500).json({ error: 'Failed to queue item', details: updErr.message });
      }
      return res.status(200).json({ success: true, message: 'Item queued for delivery.', pending_count: pending.length });
    }

    if (action === 'get_season') {
      const { data: currentSeason, error } = await supabase.from('seasons').select('*').eq('status', 'active').order('season_id', { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      return res.status(200).json(currentSeason || null);
    }

    if (action === 'get_past_seasons') {
      const { data: pastSeasons, error } = await supabase.from('past_seasons').select('*').order('season_id', { ascending: false });
      if (error) throw error;
      return res.status(200).json(pastSeasons || []);
    }

    if (action === 'create_season') {
      const { data } = payload || {};
      const now = Date.now();
      const startTime = Number(data?.start_time) || now;
      const endTime = Number(data?.end_time) || (now + 30 * 24 * 60 * 60 * 1000);
      const { data: maxRow } = await supabase.from('seasons').select('season_id').order('season_id', { ascending: false }).limit(1).maybeSingle();
      const nextId = (maxRow?.season_id || 0) + 1;
      await supabase.from('seasons').update({ status: 'ended' }).eq('status', 'active');
      const { error } = await supabase.from('seasons').insert({
        season_id: nextId,
        start_time: startTime,
        end_time: endTime,
        status: 'active'
      });
      if (error) return res.status(500).json({ error: 'Failed to create season', details: error.message });
      return res.status(200).json({ success: true, season_id: nextId });
    }

    if (action === 'update_season') {
      const { data } = payload || {};
      const clean = pickAllowed(data, ALLOWED_SEASON_FIELDS);
      if (Object.keys(clean).length === 0) return res.status(400).json({ error: 'Missing valid season fields' });

      const { data: currentSeason } = await supabase.from('seasons').select('*').eq('status', 'active').order('season_id', { ascending: false }).limit(1).maybeSingle();
      if (!currentSeason) return res.status(404).json({ error: 'No active season found' });
      const { error } = await supabase.from('seasons').update(clean).eq('season_id', currentSeason.season_id);
      if (error) return res.status(500).json({ error: 'Failed to update season', details: error.message });
      return res.status(200).json({ success: true });
    }

    if (action === 'restart_season' || action === 'end_season') {
      const { data, error } = await supabase.rpc('rpc_restart_season');
      if (error) {
        console.error('[ADMIN] Season Restart Error:', error);
        return res.status(500).json({ error: 'Supabase RPC Error', details: error.message });
      }
      if (data && !data.success) {
        return res.status(400).json({ error: data.error || 'Failed to restart season' });
      }
      return res.status(200).json({ success: true, message: 'Sezon başarıyla bitti, veriler arşivlendi, ödüller dağıtıldı ve yeni sezon başladı!' });
    }

    if (action === 'create_broadcast') {
      const { data } = payload || {};
      if (!data || !data.message) return res.status(400).json({ error: 'Missing broadcast data' });
      const durSec = Math.max(5, Math.min(Number(data.duration_seconds) || 15, 3600));
      const insertData = {
        title: String(data.title || 'ANNOUNCEMENT').slice(0, 100),
        message: String(data.message).slice(0, 500),
        expires_at: Date.now() + (durSec * 1000),
        sound: data.sound || null,
        target_steam_ids: Array.isArray(data.target_steam_ids) ? data.target_steam_ids : null
      };
      const { error } = await supabase.from('broadcasts').insert(insertData);
      if (error) return res.status(500).json({ error: 'Failed to create broadcast', details: error.message });
      return res.status(200).json({ success: true });
    }

    if (action === 'get_broadcast') {
      const { data: broadcast } = await supabase.from('broadcasts').select('*').gt('expires_at', Date.now()).limit(1).maybeSingle();
      return res.status(200).json(broadcast || null);
    }

    if (action === 'clear_broadcast') {
      const { error } = await supabase.from('broadcasts').delete().neq('id', '0');
      if (error) return res.status(500).json({ error: 'Failed to clear broadcasts', details: error.message });
      return res.status(200).json({ success: true });
    }

    // --- LICENSES ---
    if (action === 'get_licenses') {
      const licenses = await fetchAllPaginated('licenses', '*');
      return res.status(200).json(licenses);
    }
    if (action === 'delete_license') {
      const { key } = payload || {};
      if (!key) return res.status(400).json({ error: 'Missing key' });
      const { error } = await supabase.from('licenses').delete().eq('key', String(key));
      if (error) return res.status(500).json({ error: 'Failed to delete license', details: error.message });
      return res.status(200).json({ success: true });
    }

    // --- BANS ---
    if (action === 'get_bans') {
      try {
        const bans = await fetchAllPaginated('bans', '*', 'banned_at', false);
        return res.status(200).json(bans.map(b => ({
          ...b,
          value: b.value || b.steam_id,
          steam_id: b.value || b.steam_id,
          created_at: b.banned_at || b.created_at || null
        })));
      } catch {
        const fallbackBans = await fetchAllPaginated('bans', '*');
        return res.status(200).json(fallbackBans.map(b => ({
          ...b,
          value: b.value || b.steam_id,
          steam_id: b.value || b.steam_id,
          created_at: b.banned_at || b.created_at || null
        })));
      }
    }
    if (action === 'ban_player') {
      const targetValue = String(payload?.value || payload?.steam_id || '').trim();
      const reason = String(payload?.reason || 'Banned by admin').slice(0, 250);
      const expiresAt = payload?.expires_at ? new Date(payload.expires_at).toISOString() : null;
      if (!targetValue) return res.status(400).json({ error: 'Missing steam_id / HWID value' });
      const banRow = { value: targetValue, reason, banned_at: new Date().toISOString() };
      if (expiresAt && !Number.isNaN(Date.parse(expiresAt))) banRow.expires_at = expiresAt;
      const { error } = await supabase.from('bans').upsert(banRow, { onConflict: 'value' });
      if (error) return res.status(500).json({ error: 'Failed to ban player', details: error.message });
      return res.status(200).json({ success: true });
    }
    if (action === 'unban_player') {
      const targetValue = String(payload?.value || payload?.steam_id || '').trim();
      if (!targetValue) return res.status(400).json({ error: 'Missing steam_id / HWID value' });
      const { error } = await supabase.from('bans').delete().eq('value', targetValue);
      if (error) return res.status(500).json({ error: 'Failed to unban player', details: error.message });
      return res.status(200).json({ success: true });
    }

    // --- BOUNTIES ---
    if (action === 'get_bounties') {
      const { data: bounties, error } = await supabase.from('bounties').select('*, bounty_members(*)').order('created_at', { ascending: false }).limit(200);
      if (error) throw error;
      return res.status(200).json(bounties || []);
    }
    if (action === 'create_bounty') {
      const { data } = payload || {};
      if (!data) return res.status(400).json({ error: 'Missing bounty data' });
      const now = Date.now();
      const bountyId = `bounty_admin_${now}_${crypto.randomBytes(3).toString('hex')}`;
      const rawMembers = Array.isArray(data.members) ? data.members : [];
      const memberIds = Array.isArray(data.member_steam_ids) ? data.member_steam_ids : [];
      const normalizedMembers = rawMembers.length > 0
        ? rawMembers.map((m, idx) => ({
          bounty_id: bountyId,
          steam_id: String(m.steam_id || m).trim(),
          name: String(m.name || (idx === 0 ? (data.host_name || 'Host') : `Phantom ${idx}`)).slice(0, 64),
          team_type: Number(m.team_type || (idx === 0 ? 1 : 2)),
          is_killed: false
        })).filter(m => m.steam_id)
        : memberIds.map((sid, idx) => ({
          bounty_id: bountyId,
          steam_id: String(sid).trim(),
          name: idx === 0 ? String(data.host_name || 'Host').slice(0, 64) : `Member ${idx + 1}`,
          team_type: idx === 0 ? 1 : 2,
          is_killed: false
        })).filter(m => m.steam_id);

      const hostSteamId = String(data.host_steam_id || normalizedMembers[0]?.steam_id || '0');
      const bountyRow = {
        bounty_id: bountyId,
        host_steam_id: hostSteamId,
        host_name: String(data.host_name || 'Unknown Host').slice(0, 64),
        mmr_reward: Math.max(10, Math.min(Number(data.mmr_reward) || 100, 500)),
        completed: false,
        created_at: now
      };
      const { error: bErr } = await supabase.from('bounties').insert(bountyRow);
      if (bErr) return res.status(500).json({ error: 'Failed to create bounty', details: bErr.message });

      if (normalizedMembers.length > 0) {
        const { error: mErr } = await supabase.from('bounty_members').insert(normalizedMembers);
        if (mErr) return res.status(500).json({ error: 'Bounty created but member insert failed', details: mErr.message });
      }
      return res.status(200).json({ success: true, bounty_id: bountyId });
    }
    if (action === 'delete_bounty') {
      const { id } = payload || {};
      if (!id) return res.status(400).json({ error: 'Missing id' });
      const { error } = await supabase.from('bounties').delete().eq('bounty_id', String(id));
      if (error) return res.status(500).json({ error: 'Failed to delete bounty', details: error.message });
      return res.status(200).json({ success: true });
    }
    if (action === 'clear_bounties') {
      const { error } = await supabase.from('bounties').delete().neq('bounty_id', '0');
      if (error) return res.status(500).json({ error: 'Failed to clear bounties', details: error.message });
      return res.status(200).json({ success: true });
    }
    if (action === 'manual_bounty_kill') {
      const { bounty_id, killed_steam_id } = payload || {};
      if (!bounty_id || !killed_steam_id) return res.status(400).json({ error: 'Missing parameters' });
      const { error } = await supabase.from('bounty_members').update({ is_killed: true }).eq('bounty_id', String(bounty_id)).eq('steam_id', String(killed_steam_id));
      if (error) return res.status(500).json({ error: 'Failed to mark bounty kill', details: error.message });
      // Auto-complete bounty if all members are now killed
      const { data: rem } = await supabase.from('bounty_members').select('steam_id').eq('bounty_id', String(bounty_id)).eq('is_killed', false);
      if (Array.isArray(rem) && rem.length === 0) {
        await supabase.from('bounties').update({ completed: true }).eq('bounty_id', String(bounty_id));
      }
      return res.status(200).json({ success: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Supabase error', details: err.message });
  }
}
