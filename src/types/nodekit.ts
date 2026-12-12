import type {CtxSubject} from '../components/auth/types/user';
import {FeaturesConfig} from '../components/features/types';
import type {TemporalConfig} from '../components/temporal/types';
import type {Registry} from '../registry';

import {CtxInfo} from './ctx';

export interface PlatformAppConfig {
    features: FeaturesConfig;
    dynamicFeaturesEndpoint?: string;

    multitenant: boolean;
    projectIds: string[];
    dlsEnabled: boolean;
    tenantIdOverride?: string;

    accessServiceEnabled: boolean;
    accessBindingsServiceEnabled: boolean;

    masterToken: string[];

    // Stack crypto key (CONTROL_API_CRYPTO_KEY) used to encrypt secret material at rest — currently
    // the Embedding secret's RS256 private key (ADR 0003). Absent when the operator has not wired it,
    // in which case creating an Embedding secret fails fast.
    cryptoKey?: string;

    // auth
    authMethods?: string[];
    authTokenPublicKey?: string;

    swaggerEnabled?: boolean;

    temporal?: TemporalConfig;

    dynamicMasterTokenPublicKeys?: Record<string, (string | undefined)[]>;
}

export interface PlatformAppContextParams {
    info: CtxInfo;
    registry: Registry;
    // auth
    user?: CtxSubject;
}

export interface PlatformAppDynamicConfig {
    features?: FeaturesConfig;
}
