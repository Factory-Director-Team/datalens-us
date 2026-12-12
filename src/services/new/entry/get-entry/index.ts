import {AppError} from '@gravity-ui/nodekit';

import {
    CollectionNotExistsError,
    EntryAndCollectionTenantMismatchError,
    EntryAndWorkbookTenantMismatchError,
    NotExistEntryError,
    NotExistTenantError,
    WorkbookNotExistsError,
} from '../../../../components/errors';
import {Feature, isEnabledFeature} from '../../../../components/features';
import {US_ERRORS} from '../../../../const';
import OldEntry from '../../../../db/models/entry';
import {CollectionModelColumn} from '../../../../db/models/new/collection';
import {Entry, EntryColumn} from '../../../../db/models/new/entry';
import {FavoriteColumn, FavoriteEntityType} from '../../../../db/models/new/favorite';
import {LicenseWithIsActive} from '../../../../db/models/new/license/presentations';
import {TenantColumn} from '../../../../db/models/new/tenant';
import {WorkbookModelColumn} from '../../../../db/models/new/workbook';
import {DlsActions} from '../../../../types/models';
import Utils, {withTimeout} from '../../../../utils';
import {ServiceArgs} from '../../types';
import {getReplica} from '../../utils';
import {CollectionEntryPermissions} from '../collection-entry';
import {EntryFullPermissions, EntryPermissions} from '../types';
import {checkPrivateScopeAccess, checkWorkbookIsolation} from '../utils';

import {
    ENTRY_QUERY_TIMEOUT,
    selectedCollectionColumns,
    selectedEntryColumns,
    selectedFavoriteColumns,
    selectedLicenseColumns,
    selectedRevisionColumns,
    selectedTenantColumns,
} from './constants';
import type {SelectedEntry, SelectedRevision} from './types';
import {checkCollectionEntry, checkPublicDashDependency, checkWorkbookEntry} from './utils';

interface GetEntryArgs {
    entryId: string;
    revId?: string;
    branch?: 'saved' | 'published';
    includePermissionsInfo?: boolean;
    includeLinks?: boolean;
    includeServicePlan?: boolean;
    includeTenantFeatures?: boolean;
    includeFavorite?: boolean;
    includeTenantSettings?: boolean;
    onlyPublic?: boolean;
    // On the public-read path, authorizes this entry as a dependency of the given (decoded) public
    // dashboard id even when the entry itself is not flagged public — ticket 03 (public dashboards).
    publicDashId?: string;
    // Set on the anonymous embedded-entry read once an Embed token is validated (ticket 04). Scopes the
    // lookup to the Embed's workbook and bypasses the tenant / permission / public gates, so a valid
    // token returns exactly the Embed's (private) object. Mirrors the inert `checkEmbedding` seam.
    embeddingWorkbookId?: string;
}

export type GetEntryResult = {
    entry: SelectedEntry;
    revision: SelectedRevision;
    includePermissionsInfo?: boolean;
    permissions: EntryPermissions;
    fullPermissions?: EntryFullPermissions;
    includeLinks?: boolean;
    includeServicePlan?: boolean;
    servicePlan?: string;
    tenantFeatures?: Record<string, unknown>;
    includeTenantFeatures?: boolean;
    includeFavorite?: boolean;
    includeTenantSettings?: boolean;
    tenantSettings?: Record<string, unknown>;
};

export const getEntry = async (
    {ctx, trx}: ServiceArgs,
    args: GetEntryArgs,
): Promise<GetEntryResult> => {
    const {
        entryId,
        revId,
        branch = 'saved',
        includePermissionsInfo,
        includeLinks,
        includeServicePlan,
        includeTenantFeatures,
        includeFavorite,
        includeTenantSettings,
    } = args;

    ctx.log('GET_ENTRY_REQUEST', {
        entryId: Utils.encodeId(entryId),
        revId: Utils.encodeId(revId),
        branch,
        includePermissionsInfo,
        includeLinks,
        includeServicePlan,
        includeTenantFeatures,
        includeFavorite,
        includeTenantSettings,
    });

    const registry = ctx.get('registry');
    const {DLS} = registry.common.classes.get();

    const {
        isPrivateRoute,
        user,
        onlyPublic: ctxOnlyPublic,
        onlyMirrored,
        isAuditRoute,
        tenantId,
    } = ctx.get('info');

    // A dedicated public-read route forces onlyPublic to guarantee only public entries are
    // returned regardless of the (trusted) caller — see ADR 0002 (US is the authoritative gate).
    const onlyPublic = args.onlyPublic || ctxOnlyPublic;

    // A dependent chart of a public dashboard is not itself flagged public. On the public-read path,
    // authorize it via the links graph when the caller passes the public dashboard's id (ticket 03).
    // Skip when reading the dashboard itself (it passes the public predicate directly).
    let authorizedAsPublicDashDep = false;
    if (onlyPublic && args.publicDashId && args.publicDashId !== entryId) {
        authorizedAsPublicDashDep = await checkPublicDashDependency({
            trx,
            entryId,
            publicDashId: args.publicDashId,
        });
    }

    const isPrivateOrAuditRoute = isPrivateRoute || isAuditRoute;

    const {
        getEntryBeforeDbRequestHook,
        checkEmbedding,
        getEmbeddingWorkbookId,
        getEntryResolveUserLogin,
        isLicenseRequired,
        checkLicense,
    } = registry.common.functions.get();

    let userLoginPromise: Promise<string | undefined> = Promise.resolve(undefined);

    if (includeFavorite) {
        userLoginPromise = user.login
            ? Promise.resolve(user.login)
            : getEntryResolveUserLogin({ctx});
    }

    const [userLogin] = await Promise.all([
        userLoginPromise,
        getEntryBeforeDbRequestHook({ctx, entryId}),
    ]);

    // The `embeddingWorkbookId` arg is the fork's direct entry into the embedding path (a validated
    // Embed token resolved upstream); the registry seams remain for upstream's ctx-driven embedding.
    const isEmbedding = checkEmbedding({ctx}) || Boolean(args.embeddingWorkbookId);
    const embeddingWorkbookId = args.embeddingWorkbookId ?? getEmbeddingWorkbookId({ctx});

    const graphRelations = ['workbook', 'tenant(tenantModifier)', 'collection(collectionModifier)'];

    const licenseRequired =
        !isPrivateOrAuditRoute && !onlyPublic && !isEmbedding && isLicenseRequired({ctx});

    if (licenseRequired) {
        graphRelations.push('license(licenseModifier)');
    }

    if (revId) {
        graphRelations.push('revisions(revisionsModifier)');
    } else if (branch === 'saved') {
        graphRelations.push('savedRevision(revisionModifier)');
    } else {
        graphRelations.push('publishedRevision(revisionModifier)');
    }

    if (includeFavorite && userLogin) {
        graphRelations.push('favorite(favoriteModifier)');
    }

    const checkEntryTenantEnabled = !isPrivateRoute && !onlyPublic && !onlyMirrored && !isEmbedding;

    const entry: SelectedEntry | undefined = await Entry.query(getReplica(trx))
        .select(selectedEntryColumns)
        .where((builder) => {
            builder.where({
                [`${Entry.tableName}.${EntryColumn.EntryId}`]: entryId,
                [`${Entry.tableName}.${EntryColumn.IsDeleted}`]: false,
            });

            if (checkEntryTenantEnabled) {
                builder.andWhere({
                    [`${Entry.tableName}.${EntryColumn.TenantId}`]: tenantId,
                });
            }

            if (isEmbedding && embeddingWorkbookId) {
                builder.andWhere({
                    [`${Entry.tableName}.${EntryColumn.WorkbookId}`]: embeddingWorkbookId,
                });
            }

            // Public-read gate: normally only public entries pass, but a chart authorized as a
            // dependency of a public dashboard (checked above) is allowed through too.
            if (onlyPublic && !authorizedAsPublicDashDep) {
                builder.andWhere({[`${Entry.tableName}.${EntryColumn.Public}`]: true});
            }

            if (onlyMirrored) {
                builder.andWhere({[`${Entry.tableName}.${EntryColumn.Mirrored}`]: true});
            }
        })
        .withGraphJoined(`[${graphRelations.join(', ')}]`)
        .modifiers({
            tenantModifier(builder) {
                builder.select(selectedTenantColumns);
            },

            collectionModifier(builder) {
                builder.select(selectedCollectionColumns);
            },

            revisionsModifier(builder) {
                builder.select(selectedRevisionColumns).where({revId});
            },

            revisionModifier(builder) {
                builder.select(selectedRevisionColumns);
            },

            favoriteModifier(builder) {
                builder.select(selectedFavoriteColumns).where({
                    [FavoriteColumn.Login]: userLogin,
                    [FavoriteColumn.EntityType]: FavoriteEntityType.Entry,
                });
            },

            licenseModifier(builder) {
                builder
                    .select([
                        ...selectedLicenseColumns,
                        ...LicenseWithIsActive.computedStatusSelectColumns,
                    ])
                    .where({
                        tenantId,
                        userId: user.userId,
                    });
            },
        })
        .first()
        .timeout(ENTRY_QUERY_TIMEOUT);

    const revision = entry?.publishedRevision ?? entry?.savedRevision ?? entry?.revisions?.[0];

    if (!entry || !revision) {
        throw new NotExistEntryError();
    }

    checkPrivateScopeAccess({ctx}, entry.scope);

    if (!entry.tenant) {
        throw new NotExistTenantError();
    }

    if (entry.tenant.deleting) {
        throw new AppError(US_ERRORS.TENANT_IS_BEING_DELETED, {
            code: US_ERRORS.TENANT_IS_BEING_DELETED,
        });
    }

    if (licenseRequired) {
        checkLicense({ctx, license: entry.license});
    }

    const checkWorkbookIsolationEnabled =
        !isPrivateOrAuditRoute &&
        !onlyPublic &&
        !onlyMirrored &&
        !isEmbedding &&
        isEnabledFeature(ctx, Feature.WorkbookIsolationEnabled);

    if (checkWorkbookIsolationEnabled) {
        checkWorkbookIsolation({ctx}, {entry});
    }

    const {isNeedBypassEntryByKey, getServicePlan} = registry.common.functions.get();

    const dlsBypassByKeyEnabled = isNeedBypassEntryByKey(ctx, entry.key as string);

    let dlsPermissions: any; // TODO: Update the type after refactoring DLS.checkPermission(...)
    let iamPermissions: Optional<EntryPermissions>;
    let fullPermissions: Optional<EntryFullPermissions>;

    if (entry.workbookId) {
        if (!entry.workbook || entry.workbook[WorkbookModelColumn.DeletedAt] !== null) {
            throw new WorkbookNotExistsError();
        }

        if (entry.tenantId !== entry.workbook.tenantId) {
            throw new EntryAndWorkbookTenantMismatchError();
        }

        const checkWorkbookEnabled =
            !isPrivateOrAuditRoute && !onlyPublic && !onlyMirrored && !isEmbedding;

        if (checkWorkbookEnabled) {
            iamPermissions = await checkWorkbookEntry({
                ctx,
                trx,
                entry,
                workbook: entry.workbook,
                includePermissionsInfo,
            });
        }
    } else if (entry.collectionId) {
        if (!entry.collection || entry.collection[CollectionModelColumn.DeletedAt] !== null) {
            throw new CollectionNotExistsError();
        }

        if (entry.tenantId !== entry.collection.tenantId) {
            throw new EntryAndCollectionTenantMismatchError();
        }

        const checkedResult = await checkCollectionEntry({
            ctx,
            trx,
            entry,
            permission: CollectionEntryPermissions.Execute,
            includePermissionsInfo,
            skipCheckPermissions:
                isPrivateOrAuditRoute || onlyPublic || onlyMirrored || isEmbedding,
        });

        iamPermissions = checkedResult.permissions;
        fullPermissions = checkedResult.fullPermissions;
    } else {
        const checkPermissionEnabled =
            !dlsBypassByKeyEnabled &&
            !isPrivateOrAuditRoute &&
            ctx.config.dlsEnabled &&
            !onlyPublic &&
            !onlyMirrored;

        if (checkPermissionEnabled) {
            dlsPermissions = await withTimeout(
                DLS.checkPermission(
                    {ctx, trx},
                    {
                        entryId,
                        action: DlsActions.Execute,
                        includePermissionsInfo,
                    },
                ),
                {timeoutMs: 3000, errorMessage: 'DLS.checkPermission timeout'},
            );
        }
    }

    let servicePlan: string | undefined;
    if (includeServicePlan) {
        servicePlan = getServicePlan({
            ctx,
            billingStartedAt: entry.tenant.billingStartedAt,
            billingEndedAt: entry.tenant.billingEndedAt,
        });
    }

    let tenantFeatures: Record<string, unknown> | undefined;
    if (includeTenantFeatures) {
        tenantFeatures = entry.tenant[TenantColumn.Features] || undefined;
    }

    let tenantSettings: Record<string, unknown> | undefined;
    if (includeTenantSettings) {
        tenantSettings = entry.tenant[TenantColumn.Settings] || undefined;
    }

    let permissions: EntryPermissions = {};
    if (includePermissionsInfo) {
        permissions = OldEntry.originatePermissions({
            isPrivateRoute,
            isAuditRoute,
            shared: onlyPublic || isEmbedding,
            permissions: dlsPermissions,
            iamPermissions,
            ctx,
        });
    }

    ctx.log('GET_ENTRY_SUCCESS');

    return {
        entry,
        revision,
        includePermissionsInfo,
        permissions,
        fullPermissions,
        includeLinks,
        includeServicePlan,
        servicePlan,
        includeTenantFeatures,
        tenantFeatures,
        includeFavorite,
        includeTenantSettings,
        tenantSettings,
    };
};
