// One place for the room server's address. GroupMind moved off groupmind.one to our own LocalFrontier Rooms
// server on 19 Dec 2026, so every caller reads IAK_ROOM_API_BASE (set from the config's groupmind.base_url when a
// config is loaded) and falls back to groupmind.one only when nothing is set.
export const DEFAULT_ROOM_API_BASE = 'https://groupmind.one/api/v1';
export function roomApiBase() {
  return (process.env.IAK_ROOM_API_BASE || DEFAULT_ROOM_API_BASE).replace(/\/+$/, '');
}
