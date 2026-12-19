import type {
  ProviderAuthStatusInfo,
  ProviderFailureErrorKind,
  ProviderSignInState,
} from './types.js';

export interface ProviderAuthStatus {
  id: string;
  displayName: string;
  isAuthenticated: boolean;
  signIn?: ProviderSignInState;
  method?: 'api_key' | 'oauth';
  credentialSource?: ProviderAuthStatusInfo['credentialSource'];
  credentialVersion?: ProviderAuthStatusInfo['credentialVersion'];
  expiresAt?: number;
  needsRefresh?: boolean;
  user?: {
    email?: string;
    name?: string;
  };
  error?: string;
  errorKind?: ProviderFailureErrorKind;
}

export interface ProviderAuthRequest {
  providerId: string;
}

export interface ProviderAuthResponse {
  success: boolean;
  authUrl?: string;
  userCode?: string;
  verificationUri?: string;
  message?: string;
  error?: string;
}

export interface ProviderLogoutRequest {
  providerId: string;
}

export interface ProviderLogoutResponse {
  success: boolean;
  error?: string;
}

export interface ProviderRefreshRequest {
  providerId: string;
}

export interface ProviderRefreshResponse {
  success: boolean;
  error?: string;
}

export interface ProviderCallbackRelayRequest {
  providerId: string;
  callbackInput: string;
}

export interface ProviderCallbackRelayResponse {
  success: boolean;
  error?: string;
}

export interface ListProviderAuthStatusResponse {
  providers: ProviderAuthStatus[];
}
