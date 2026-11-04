import { authHeaders } from './authService';

async function request(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(),
      ...options.headers,
    },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// Groups
export const getGroups = () => request('/api/groups');
export const getGroup = (id) => request(`/api/groups/${id}`);
export const createGroup = (name, description) =>
  request('/api/groups', { method: 'POST', body: JSON.stringify({ name, description }) });
export const updateGroup = (id, fields) =>
  request(`/api/groups/${id}`, { method: 'PUT', body: JSON.stringify(fields) });
export const deleteGroup = (id) =>
  request(`/api/groups/${id}`, { method: 'DELETE' });
export const joinGroup = (code) =>
  request('/api/groups/join', { method: 'POST', body: JSON.stringify({ code }) });
// deleteIfLast: the page told the last one out that leaving deletes the vault (409 otherwise).
export const leaveGroup = (id, { deleteIfLast = false } = {}) =>
  request(`/api/groups/${id}/leave`, { method: 'DELETE', body: JSON.stringify({ deleteIfLast }) });

// Secrets
export const getGroupSecrets = (groupId) => request(`/api/secrets/group/${groupId}`);
export const addSecret = (groupId, content) =>
  request(`/api/secrets/group/${groupId}`, {
    method: 'POST',
    body: JSON.stringify({ content }),
  });
export const submitSecret = (id) =>
  request(`/api/secrets/${id}/submit`, { method: 'PATCH' });
export const unsubmitSecret = (id) =>
  request(`/api/secrets/${id}/unsubmit`, { method: 'PATCH' });
// Starts a run (202 { run }); it goes on in the background. getCompareRun follows it.
export const triggerCompare = (groupId) =>
  request(`/api/secrets/group/${groupId}/compare`, { method: 'POST' });
export const getCompareRun = (groupId) => request(`/api/secrets/group/${groupId}/compare`);
export const deleteSecret = (id) =>
  request(`/api/secrets/${id}`, { method: 'DELETE' });

// Admin (/admin)
export const adminGetStatus = () => request('/api/admin/status');
export const adminGetGroups = () => request('/api/admin/groups');
export const adminGetGroup = (id) => request(`/api/admin/groups/${id}`);

// AI Config
export const getAiConfig = () => request('/api/ai/config');
export const saveAiConfig = (provider, api_key, model) =>
  request('/api/ai/config', { method: 'PUT', body: JSON.stringify({ provider, api_key, model }) });
export const deleteAiConfig = () =>
  request('/api/ai/config', { method: 'DELETE' });
export const testAiConnection = () =>
  request('/api/ai/test', { method: 'POST' });
