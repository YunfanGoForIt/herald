// SDK domain: authentication, actor resolution, team RBAC guards, and pluggable auth providers.
export {
 getActor, setActor, requireRole, requireSpaceAccess, requireTaskAccess, spacesForUser, readableSpaces, writableSpaces, taskVisibility, normalizeRole, isTeamMode, personalOnboarded,
 type Actor, type ActorRole,
} from '../auth/guard.ts';
export {isAdminId} from '../access/who.ts';
export {authProviders, publicAuthProviders, pluginAuthorize} from '../extensions.ts';
