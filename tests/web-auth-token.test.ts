import { beforeEach, describe, expect, it } from "vitest";

import {
  clearGatewayAuthToken,
  getDataAuthToken,
  getGatewayAuthToken,
  setDataAuthToken,
  setGatewayAuthToken,
} from "../packages/web/utils/authToken";

describe("gateway auth token memory store", () => {
  beforeEach(() => {
    clearGatewayAuthToken();
  });

  it("keeps the token only in process memory", () => {
    expect(getGatewayAuthToken()).toBeNull();

    setGatewayAuthToken("abc123");
    expect(getGatewayAuthToken()).toBe("abc123");

    clearGatewayAuthToken();
    expect(getGatewayAuthToken()).toBeNull();
  });

  it("uses a separate data token when supplied and clears both on logout", () => {
    setGatewayAuthToken("admin");
    expect(getDataAuthToken()).toBe("admin");
    setDataAuthToken("data");
    expect(getDataAuthToken()).toBe("data");
    expect(getGatewayAuthToken()).toBe("admin");
    clearGatewayAuthToken();
    expect(getDataAuthToken()).toBeNull();
    expect(getGatewayAuthToken()).toBeNull();
  });
});
