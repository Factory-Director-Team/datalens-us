import type {AppRouteHandler} from '@gravity-ui/expresskit';

import {inProject} from '../../db/project-isolation';
import {AccessServicePermissionDeniedError} from '../errors';

import {UserRole} from './constants/role';

// Explicit allowlists: a future endpoint never inherits access in project mode.
const embeddedReads = new Set(['getEntry', 'getEntryMeta', 'getWorkbook', 'getColorPalettes']);
const directReads = new Set([
    ...embeddedReads,
    'home',
    'getEntryAccessDescription',
    'checkEntriesExistence',
    'getEntries',
    'getEntriesV2',
    'getRevisions',
    'getRelations',
    'getEntriesRelations',
    'getEntriesData',
    'getEntriesMeta',
    'getEntriesAnnotation',
    'verifyLockExistence',
    'getState',
    'getFavorites',
    'getWorkbookContent',
    'getWorkbooks',
    'getWorkbooksListByIds',
    'getCollection',
    'getCollectionsListByIds',
    'getCollectionContent',
    'getStructureItems',
    'getRootCollectionPermissions',
    'getCollectionBreadcrumbs',
    'getColorPalette',
    'getTenantDetails',
]);
const directEdits = new Set([
    'createEntry',
    'updateEntry',
    'renameEntry',
    'deleteEntry',
    'createLock',
    'deleteLock',
    'extendLock',
    'createState',
    'addFavorite',
    'deleteFavorite',
    'renameFavorite',
    'updateWorkbook',
    'createWorkbook',
    'deleteWorkbook',
    'deleteWorkbooks',
    'moveWorkbook',
    'moveWorkbooks',
    'copyWorkbook',
    'createCollection',
    'deleteCollection',
    'deleteCollections',
    'moveCollection',
    'moveCollections',
    'updateCollection',
    'copyEntryToWorkbook',
    'copyEntriesToWorkbook',
    'createColorPalette',
    'updateColorPalette',
    'deleteColorPalette',
]);

export function projectRoute(key: string, handler: AppRouteHandler): AppRouteHandler {
    return async (req, res) => {
        const user = req.ctx.get('user');
        if (user?.type !== 'user' || !user.project || req.routeInfo.private) {
            throw new AccessServicePermissionDeniedError();
        }
        const project = user.project;
        const readOnly = !directEdits.has(key);
        if (project.mode === 'embed') {
            if (!embeddedReads.has(key) || req.query.revId || req.query.branch === 'saved') {
                throw new AccessServicePermissionDeniedError();
            }
            if (key === 'getEntry' || key === 'getEntryMeta') {
                // Both controllers use manualDecodeId and parse the encoded path after this check.
                req.query.branch = 'published';
            }
        } else if (readOnly ? !directReads.has(key) : user.roles.includes(UserRole.Viewer)) {
            throw new AccessServicePermissionDeniedError();
        }

        // All US endpoints return a single JSON response. Delay sending it until
        // COMMIT has succeeded, including deferred integrity checks.
        const {db} = req.ctx.get('registry').getDbInstance();
        const send = res.send;
        let response: unknown;
        res.send = (data) => {
            response = data;
            return res;
        };
        try {
            await inProject(db.primary, project, {readOnly, role: user.roles[0]}, async () => {
                await handler(req, res);
            });
        } catch (error) {
            const dbError = error as {code?: string; nativeError?: {code?: string}};
            if (dbError?.code === '42501' || dbError?.nativeError?.code === '42501') {
                throw new AccessServicePermissionDeniedError();
            }
            throw error;
        } finally {
            res.send = send;
        }
        res.setHeader('Cache-Control', 'private, no-store');
        return res.send(response);
    };
}
