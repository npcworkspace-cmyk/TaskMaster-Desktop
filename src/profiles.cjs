'use strict';

const { randomUUID } = require('node:crypto');
const { isProfileId, openProfileData } = require('./profile-data.cjs');

const NAME_LIMIT = 80;
const LAUNCH_MODES = new Set(['behind', 'foreground', 'headless']);

function profileName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > NAME_LIMIT) throw Error('资料名称需为 1 至 80 个字符。');
  return name;
}

function sanitizeMetaPatch(patch = {}) {
  const out = {};
  if (patch.group !== undefined) {
    const g = String(patch.group || '').trim().slice(0, 60);
    out.group = g || undefined;
  }
  if (patch.notes !== undefined) {
    const n = String(patch.notes || '').trim().slice(0, 500);
    out.notes = n || undefined;
  }
  if (patch.color !== undefined) {
    const c = String(patch.color || '').trim();
    out.color = /^#[0-9a-f]{3,8}$/i.test(c) ? c : undefined;
  }
  if (patch.tags !== undefined) {
    const tags = Array.isArray(patch.tags)
      ? [...new Set(patch.tags.map(t => String(t || '').trim().slice(0, 32)).filter(Boolean))].slice(0, 12)
      : [];
    out.tags = tags.length ? tags : undefined;
  }
  if (patch.launchMode !== undefined) {
    out.launchMode = LAUNCH_MODES.has(patch.launchMode) ? patch.launchMode : undefined;
  }
  if (patch.keepOpenAfterTask !== undefined) {
    out.keepOpenAfterTask = patch.keepOpenAfterTask === true ? true : undefined;
  }
  if (patch.muted !== undefined) {
    out.muted = patch.muted === true ? true : undefined;
  }
  if (patch.assetDiet !== undefined) {
    out.assetDiet = patch.assetDiet === true ? true : undefined;
  }
  if (patch.lang !== undefined) {
    const l = String(patch.lang || '').trim().slice(0, 24);
    out.lang = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(l) ? l : undefined;
  }
  if (patch.timezone !== undefined) {
    const tz = String(patch.timezone || '').trim().slice(0, 64);
    out.timezone = /^[A-Za-z0-9_/+.-]{2,64}$/.test(tz) ? tz : undefined;
  }
  if (patch.startupUrls !== undefined) {
    const urls = Array.isArray(patch.startupUrls)
      ? patch.startupUrls.map(u => String(u || '').trim()).filter(u => /^https?:\/\//i.test(u)).slice(0, 10)
      : [];
    out.startupUrls = urls.length ? urls : undefined;
  }
  if (patch.windowBounds !== undefined) {
    const b = patch.windowBounds;
    if (b && Number.isFinite(b.width) && Number.isFinite(b.height)) {
      out.windowBounds = {
        x: Number.isFinite(b.x) ? Math.round(b.x) : undefined,
        y: Number.isFinite(b.y) ? Math.round(b.y) : undefined,
        width: Math.max(480, Math.min(3840, Math.round(b.width))),
        height: Math.max(360, Math.min(2160, Math.round(b.height))),
      };
    } else {
      out.windowBounds = undefined;
    }
  }
  if (patch.lastUsedAt !== undefined) {
    out.lastUsedAt = typeof patch.lastUsedAt === 'string' && patch.lastUsedAt ? patch.lastUsedAt : undefined;
  }
  return out;
}

function validState(state) {
  return Array.isArray(state?.profiles) && state.profiles.every(profile => isProfileId(profile?.id) &&
    typeof profile.name === 'string' && profile.name.trim().length > 0 && profile.name.length <= NAME_LIMIT) &&
    new Set(state.profiles.map(profile => profile.id)).size === state.profiles.length &&
    state.profiles.some(profile => profile.id === state.defaultId);
}

async function loadProfiles(filename) {
  const store = await openProfileData(filename, () => {
    const id = randomUUID();
    return { defaultId: id, profiles: [{ id, name: '默认资料' }] };
  }, validState);
  const list = () => structuredClone(store.get());
  const get = (id = store.get().defaultId) => {
    const profile = store.get().profiles.find(item => item.id === id);
    return profile ? { ...profile } : undefined;
  };
  function resolve(value) {
    const byId = get(value);
    if (byId || typeof value !== 'string') return byId;
    const key = name => name.normalize('NFKC').trim().toLowerCase();
    const matches = store.get().profiles.filter(profile => key(profile.name) === key(value));
    if (matches.length > 1) throw Error('这组名称对应多份浏览资料，请使用资料 ID。');
    return matches.length === 1 ? { ...matches[0] } : undefined;
  }
  function requireProfile(state, id) {
    const profile = state.profiles.find(item => item.id === id);
    if (!profile) throw Error('找不到这份浏览资料。');
    return profile;
  }
  return {
    list,
    get,
    resolve,
    create: name => store.update(state => {
      const profile = { id: randomUUID(), name: profileName(name) };
      state.profiles.push(profile);
      return { ...profile };
    }),
    rename: (id, name) => store.update(state => {
      const profile = requireProfile(state, id);
      profile.name = profileName(name);
      return { ...profile };
    }),
    updateMeta: (id, patch) => store.update(state => {
      const profile = requireProfile(state, id);
      const clean = sanitizeMetaPatch(patch);
      for (const [k, v] of Object.entries(clean)) {
        if (v === undefined) delete profile[k];
        else profile[k] = v;
      }
      return { ...profile };
    }),
    touch: id => store.update(state => {
      const profile = state.profiles.find(item => item.id === id);
      if (profile) profile.lastUsedAt = new Date().toISOString();
    }),
    setDefault: id => store.update(state => {
      const profile = requireProfile(state, id);
      state.defaultId = profile.id;
      return { ...profile };
    }),
    remove: id => store.update(state => {
      requireProfile(state, id);
      state.profiles = state.profiles.filter(profile => profile.id !== id);
      if (!state.profiles.length) state.profiles.push({ id: randomUUID(), name: '默认资料' });
      if (state.defaultId === id) state.defaultId = state.profiles[0].id;
      return state.defaultId;
    }),
    ensureLegacy: records => store.update(state => {
      const ids = new Set(state.profiles.map(profile => profile.id));
      for (const record of records) {
        const id = record?.profileId || record?.id;
        if (!isProfileId(id) || ids.has(id)) continue;
        const title = typeof record.title === 'string' ? record.title.trim().slice(0, NAME_LIMIT) : '';
        state.profiles.push({ id, name: title || '原有浏览资料' });
        ids.add(id);
      }
    })
  };
}

module.exports = { loadProfiles };
