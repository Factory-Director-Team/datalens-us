import {AuthPolicy} from '@gravity-ui/expresskit';
import {AppConfig} from '@gravity-ui/nodekit';

import {appValidationErrorHandler} from '../components/api-docs';
import {projectIds} from '../components/auth/project';
import {
    APP_NAME,
    AUTHORIZATION_HEADER,
    US_DYNAMIC_MASTER_TOKEN_HEADER,
    US_MASTER_TOKEN_HEADER,
} from '../const';
import {getEnvCert, getEnvTokenVariable, getEnvVariable, isTrueArg} from '../utils/env-utils';

const isAuthServiceEnabled = isTrueArg(getEnvVariable('AUTH_ENABLED'));

const multitenant = process.env.MULTITENANCY_ENABLED === 'true';
if (multitenant && (!isAuthServiceEnabled || !process.env.AUTH_TOKEN_PUBLIC_KEY)) {
    throw new Error('Project isolation requires AUTH_ENABLED and the gateway verification key');
}

export default {
    appName: APP_NAME,

    appSocket: 'dist/run/server.sock',

    expressTrustProxyNumber: 3,
    expressBodyParserJSONConfig: {
        limit: '50mb',
    },
    expressBodyParserURLEncodedConfig: {
        limit: '50mb',
        extended: false,
    },

    appAuthPolicy: isAuthServiceEnabled ? AuthPolicy.required : AuthPolicy.disabled,
    appAuthDisableRedirect: true,

    appSensitiveKeys: [US_MASTER_TOKEN_HEADER, US_DYNAMIC_MASTER_TOKEN_HEADER],
    appSensitiveHeaders: [
        US_MASTER_TOKEN_HEADER,
        US_DYNAMIC_MASTER_TOKEN_HEADER,
        ...(multitenant ? [AUTHORIZATION_HEADER] : []),
    ],

    // auth
    authMethods: ['datalens-auth'],
    authTokenPublicKey: getEnvCert(process.env.AUTH_TOKEN_PUBLIC_KEY),

    multitenant,
    projectIds: multitenant ? projectIds(process.env.MULTITENANCY_PROJECTS) : [],
    tenantIdOverride: multitenant ? undefined : 'common',

    dlsEnabled: false,
    accessServiceEnabled: isAuthServiceEnabled,
    accessBindingsServiceEnabled: isAuthServiceEnabled,

    masterToken: getEnvTokenVariable('MASTER_TOKEN'),

    // Reuse the stack crypto key that already protects connection secrets, so the operator manages one
    // secret, not a new one (spec US 28). Used to encrypt the Embedding secret's private key at rest.
    cryptoKey: getEnvVariable('CONTROL_API_CRYPTO_KEY'),

    features: {},

    debug: isTrueArg(getEnvVariable('DEBUG')),

    swaggerEnabled: !multitenant && !isTrueArg(getEnvVariable('DISABLE_SWAGGER')),

    temporal: {
        address: getEnvVariable('TEMPORAL_ADDRESS') || 'localhost:7233',
        namespace: getEnvVariable('TEMPORAL_NAMESPACE') || 'default',
    },

    dynamicMasterTokenPublicKeys: {
        ui: [
            getEnvCert(process.env.UI_MASTER_TOKEN_PUBLIC_KEY_PRIMARY),
            getEnvCert(process.env.UI_MASTER_TOKEN_PUBLIC_KEY_SECONDARY),
        ],
        bi: [
            getEnvCert(process.env.BI_MASTER_TOKEN_PUBLIC_KEY_PRIMARY),
            getEnvCert(process.env.BI_MASTER_TOKEN_PUBLIC_KEY_SECONDARY),
        ],
    },

    appValidationErrorHandler,
} as Partial<AppConfig>;
