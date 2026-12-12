import {generateKeyPairSync} from 'node:crypto';

import {ExpressKit} from '@gravity-ui/expresskit';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import {createAppRoutes} from '../../../../..';
import {appAuth} from '../../../../../components/auth/middlewares/app-auth';
import {projectIds} from '../../../../../components/auth/project';
import {Model} from '../../../../../db';
import {inProject, initializeProjects} from '../../../../../db/project-isolation';
import {registry} from '../../../../../registry';
import {routes} from '../../../routes';
import {appConfig, appNodekit, authPrivateRoute, app as legacyApp} from '../auth';
import {mockWorkbookEntry} from '../helpers';

const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
const {db} = registry.getDbInstance();
let app = legacyApp;

const editor = 'datalens.editor';
const viewer = 'datalens.viewer';

function signed(req: request.Test, project: unknown, role = editor) {
    const token = jwt.sign(
        {userId: 'abcde234567ab', sessionId: 'test', roles: [role], project},
        privateKey,
        {algorithm: 'PS256', expiresIn: 120},
    );
    return req.set('Authorization', 'Bearer ' + token);
}
function direct(req: request.Test, id = 'hr', role = editor) {
    return signed(req, {mode: 'direct', id}, role);
}

async function createWorkbook(id: string) {
    const response = await direct(request(app).post(routes.workbooks), id)
        .send({title: 'Shared title'})
        .expect(200);
    return response.body.workbookId as string;
}

async function createEntry(
    id: string,
    workbookId: string,
    name: string,
    links?: Record<string, string>,
) {
    const response = await direct(request(app).post(routes.entries), id)
        .send({...mockWorkbookEntry, workbookId, name, mode: 'publish', links})
        .expect(200);
    return response.body.entryId as string;
}

describe('project isolation with real PS256 verification and PostgreSQL', () => {
    let bookA: string;
    let bookB: string;
    let allowed: string;
    let blocked: string;
    let dependency: string;
    let other: string;

    beforeAll(async () => {
        jest.mocked(appAuth).mockImplementation(
            jest.requireActual('../../../../../components/auth/middlewares/app-auth').appAuth,
        );
        appConfig.authTokenPublicKey = publicKey.export({format: 'pem', type: 'spki'}).toString();
        await signed(request(app).get(routes.workbooks), undefined).expect(200);
        appConfig.multitenant = true;
        appConfig.projectIds = projectIds('hr,project-b');
        app = new ExpressKit(appNodekit, createAppRoutes()).express;
        await initializeProjects(db.primary, appConfig.projectIds);
        bookA = await createWorkbook('hr');
        bookB = await createWorkbook('project-b');
        dependency = await createEntry('hr', bookA, 'dependency');
        allowed = await createEntry('hr', bookA, 'allowed', {widget: dependency});
        blocked = await createEntry('hr', bookA, 'not embedded');
        other = await createEntry('project-b', bookB, 'another tenant');
        await initializeProjects(db.primary, appConfig.projectIds);
    });

    test('never falls back to common or accepts a master, missing or unknown project', async () => {
        for (const id of ['common', 'unknown', '', 'HR']) {
            await direct(request(app).get(routes.workbooks), id).expect(401);
        }
        await signed(request(app).get(routes.workbooks), undefined).expect(401);
        await request(app).get(routes.workbooks).expect(401);
        await authPrivateRoute(request(app).get(routes.allWorkbooks)).expect(403);
        await authPrivateRoute(request(app).get(routes.embeddedEntry)).expect(403);
        await authPrivateRoute(request(app).get(routes.publicEntries(allowed))).expect(403);
    });

    test('simultaneous searches and reads stay within the signed project even for administrators', async () => {
        await Promise.all(
            ['hr', 'project-b', 'hr', 'project-b'].map(async (id) => {
                const response = await direct(
                    request(app).get(routes.workbooks),
                    id,
                    'datalens.admin',
                )
                    .set('x-dl-tenantid', id === 'hr' ? 'project-b' : 'hr')
                    .query({filterString: 'Shared'})
                    .expect(200);
                expect(response.text).toContain(id === 'hr' ? bookA : bookB);
                expect(response.text).not.toContain(id === 'hr' ? bookB : bookA);
            }),
        );
        await direct(request(app).get(routes.entries + '/' + other)).expect(404);
        await direct(request(app).get(routes.workbooks + '/' + bookB)).expect(404);
        await direct(request(app).delete(routes.workbooks + '/' + bookB)).expect(404);
        await direct(request(app).get(routes.workbooks + '/' + bookB), 'project-b').expect(200);
        await direct(request(app).post(routes.workbooks), 'hr', viewer)
            .send({title: 'no'})
            .expect(403);
        await direct(request(app).post(routes.entries + '/' + allowed + '/publication')).expect(
            403,
        );
        await direct(request(app).post(routes.embeds)).expect(403);
    });

    test('rejects references across projects and never returns an uncommitted success', async () => {
        await direct(request(app).post(routes.entries))
            .send({
                ...mockWorkbookEntry,
                workbookId: bookA,
                name: 'denied',
                links: {foreign: other},
            })
            .expect(403);
        // Force a failure after the handler has sent its pending 200 and saved its work.
        await db.primary.raw(`
            CREATE FUNCTION reject_test_book() RETURNS trigger AS $$
            BEGIN
                RAISE EXCEPTION 'Rejected in deferred constraint' USING ERRCODE = '42501';
            END $$ LANGUAGE plpgsql;
            CREATE CONSTRAINT TRIGGER reject_test_book AFTER INSERT ON workbooks
            DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_test_book();
        `);
        try {
            const response = await direct(request(app).post(routes.workbooks))
                .send({title: 'Rollback'})
                .expect(403);
            expect(response.body.workbookId).toBeUndefined();
            expect(await db.primary('workbooks').where({title: 'Rollback'})).toHaveLength(0);
        } finally {
            await db.primary.raw(
                'DROP TRIGGER reject_test_book ON workbooks; DROP FUNCTION reject_test_book()',
            );
        }
    });

    test('allows editing and deletion only in the project owning the collection', async () => {
        const created = await direct(request(app).post(routes.collections))
            .send({title: 'Workspace', parentId: null})
            .expect(200);
        const collection = routes.collections + '/' + created.body.collectionId;
        await direct(request(app).get(collection), 'project-b').expect(404);
        await direct(request(app).delete(collection), 'project-b').expect(404);
        await direct(request(app).get(collection)).expect(200);
        await direct(request(app).post(collection + '/update'))
            .send({title: 'Updated'})
            .expect(200);
        await direct(request(app).delete(collection)).expect(200);
    });

    test('requires a project admin to create or alter connection definitions', async () => {
        const payload = {
            ...mockWorkbookEntry,
            scope: 'connection',
            type: 'postgres',
            name: 'Source',
            workbookId: bookB,
            mode: 'publish',
        };
        await direct(request(app).post(routes.entries), 'project-b').send(payload).expect(403);
        const created = await direct(
            request(app).post(routes.entries),
            'project-b',
            'datalens.admin',
        )
            .send(payload)
            .expect(200);
        const url = routes.entries + '/' + created.body.entryId;
        await direct(request(app).get(url), 'project-b').expect(200);
        await direct(request(app).post(url), 'project-b')
            .send({data: {name: 'Changed'}, mode: 'publish'})
            .expect(403);
        await direct(request(app).delete(url), 'project-b').expect(403);
        await direct(request(app).get(url), 'project-b').expect(200);
    });

    test('recovers from edit lock conflicts without leaving the request transaction aborted', async () => {
        const url = routes.locks + '/' + allowed;
        await direct(request(app).post(url)).send({duration: 60000}).expect(200);
        await direct(request(app).post(url)).send({duration: 60000}).expect(423);
        await direct(request(app).post(url)).send({duration: 60000, force: true}).expect(200);
        await direct(request(app).delete(url)).query({force: 'true'}).expect(200);
    });

    test('an iframe reads only its published dashboard and enumerated dependencies', async () => {
        const scope = {
            mode: 'embed',
            id: 'hr',
            workbookId: bookA,
            entryIds: [allowed, dependency, other],
        };
        const embed = (req: request.Test) => signed(req, scope, viewer);
        await signed(request(app).get(routes.entries + '/' + allowed), scope).expect(401);
        for (const id of [allowed, dependency]) {
            await embed(request(app).get(routes.entries + '/' + id))
                .query({branch: 'published', includeLinks: 'true'})
                .expect(200);
        }
        await embed(request(app).get(routes.entries + '/' + allowed)).expect(200);
        await embed(request(app).get(routes.getEntryMetaRoute(allowed))).expect(200);
        await embed(request(app).get(routes.getEntryMetaRoute(blocked))).expect(404);
        await embed(request(app).get(routes.entries + '/' + blocked)).expect(404);
        await embed(request(app).get(routes.entries + '/' + other)).expect(404);
        await embed(request(app).get(routes.entries + '/' + allowed))
            .query({branch: 'saved'})
            .expect(403);
        await embed(request(app).get(routes.workbooks + '/' + bookA)).expect(200);
        await embed(request(app).get(routes.workbooks + '/' + bookB)).expect(404);
        await embed(request(app).get(routes.structureItems)).expect(403);
        await embed(request(app).get(routes.entries)).expect(403);
        await embed(request(app).post(routes.getEntriesMeta)).expect(403);
        await embed(request(app).delete(routes.entries + '/' + allowed)).expect(403);
    });

    test('RLS scopes even unfiltered model queries and rejects cross-tenant writes', async () => {
        const project = {mode: 'direct', id: 'hr'} as const;
        await inProject(db.primary, project, {readOnly: true, role: editor}, async () => {
            expect(await Model.replica('entries').distinct('tenantId')).toEqual([{tenantId: 'hr'}]);
            expect(await Model.primary('revisions').select('entryId')).toHaveLength(3);
        });
        await expect(
            inProject(db.primary, project, {readOnly: false, role: editor}, async () => {
                await Model.primary('workbooks').update({tenantId: 'project-b'});
            }),
        ).rejects.toMatchObject({code: '42501'});
    });
});
