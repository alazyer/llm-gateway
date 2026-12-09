let gatewayAuthToken: string | null = null;
let dataAuthToken: string | null = null;

export function getGatewayAuthToken(): string | null {
  return gatewayAuthToken;
}

export function setGatewayAuthToken(token: string): void {
  gatewayAuthToken = token;
}

export function clearGatewayAuthToken(): void {
  gatewayAuthToken = null;
  dataAuthToken = null;
}

export function getDataAuthToken(): string | null {
  return dataAuthToken ?? gatewayAuthToken;
}

export function setDataAuthToken(token: string | null): void {
  dataAuthToken = token;
}
