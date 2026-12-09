import { assertSecureSecret, getSecretProblem, MIN_SECRET_LENGTH } from "@/lib/env-check";

const GOOD = "a".repeat(MIN_SECRET_LENGTH);

describe("getSecretProblem", () => {
  it.each([undefined, null, "", "   "])("should reject a missing or empty secret (%p)", (value) => {
    expect(getSecretProblem(value)).toMatch(/missing or empty/);
  });

  it.each([
    "changeme-in-prod",
    "your-secret-key-here",
    "CHANGEME-IN-PROD",
    "  your-secret-key-here  ",
  ])("should reject the placeholder %p", (value) => {
    expect(getSecretProblem(value)).toMatch(/placeholder/);
  });

  it("should reject a secret one character below the minimum", () => {
    expect(getSecretProblem(GOOD.slice(1))).toMatch(/too short/);
  });

  it("should accept a secret of exactly the minimum length", () => {
    expect(getSecretProblem(GOOD)).toBeNull();
  });

  it("should accept a longer secret and a real openssl-style value", () => {
    expect(getSecretProblem(GOOD + "b")).toBeNull();
    expect(getSecretProblem("q3Zl0w9bX1m8kqf5T2yJc7nVdR4uHsPa6Eo/gW+iYtA=")).toBeNull();
  });
});

describe("assertSecureSecret", () => {
  it("should throw an error that explains how to generate a secret", () => {
    expect(() => assertSecureSecret("")).toThrow(/openssl rand -base64 32/);
  });

  it("should not throw for a valid secret", () => {
    expect(() => assertSecureSecret(GOOD)).not.toThrow();
  });
});
