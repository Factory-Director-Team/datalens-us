import {z} from 'zod';

import Utils from '../../utils';

import {UserRole} from './constants/role';
import {ACCESS_TOKEN_TYPE} from './constants/token';

const slug = z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,62}$/)
    .refine((id) => id !== 'common');
const encodedId = z
    .string()
    .regex(/^[a-z0-9]{13}$/)
    .transform((id) => Utils.decodeId(id));

const project = z.discriminatedUnion('mode', [
    z.strictObject({id: slug, mode: z.literal('direct')}),
    z.strictObject({
        id: slug,
        mode: z.literal('embed'),
        workbookId: encodedId,
        entryIds: z.array(encodedId).min(1).max(1000),
    }),
]);

export type Project = z.infer<typeof project>;

const projectToken = z.object({
    type: z.literal(ACCESS_TOKEN_TYPE.USER).optional(),
    userId: z.string().min(1),
    sessionId: z.string().min(1),
    roles: z.tuple([z.enum([UserRole.Viewer, UserRole.Editor, UserRole.Admin])]),
    exp: z.number().int().positive(),
    project,
});

// Called only after checking the gateway signature. No fallback to a global role or tenant.
export function readProject(token: unknown, projects: string[]): Project {
    const {project: scope, roles} = projectToken.parse(token);
    if (!projects.includes(scope.id) || (scope.mode === 'embed' && roles[0] !== UserRole.Viewer)) {
        throw new Error('Invalid project authorization');
    }
    return scope;
}

export function projectIds(value: string | undefined) {
    return z
        .array(slug)
        .min(1)
        .parse(value?.split(',').map((id) => id.trim()));
}
