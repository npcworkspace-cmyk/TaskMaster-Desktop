'use strict';

const { randomUUID } = require('node:crypto');
const { isProfileId, openProfileData } = require('./profile-data.cjs');

const NAME_LIMIT = 80;

function profileName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > NAME_LIMIT) throw Error('资料名称需为 1 至 80 个字符。');
  return name;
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
