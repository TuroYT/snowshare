import { decrypt, encrypt } from "@/lib/crypto-link";
import { looksEncrypted, planRotation, rotateValue } from "@/lib/secret-rotation";

const OLD = "o".repeat(32);
const NEW = "n".repeat(32);

describe("looksEncrypted", () => {
  it("should recognise v2 values and not plaintext", () => {
    expect(looksEncrypted(encrypt("x", OLD))).toBe(true);
    expect(looksEncrypted("smtp-password")).toBe(false);
    expect(looksEncrypted("a:b:c")).toBe(false);
    expect(looksEncrypted("v2:a:b:c")).toBe(false);
    expect(looksEncrypted("")).toBe(false);
  });
});

describe("rotateValue", () => {
  it("should round trip old to new", () => {
    const result = rotateValue(encrypt("JBSWY3DPEHPK3PXP", OLD), OLD, NEW);
    expect(result.status).toBe("rotated");
    if (result.status === "rotated") {
      expect(decrypt(result.value, NEW)).toBe("JBSWY3DPEHPK3PXP");
      expect(() => decrypt(result.value, OLD)).toThrow();
    }
  });

  it("should rotate an empty plaintext encrypted value", () => {
    const result = rotateValue(encrypt("", OLD), OLD, NEW);
    expect(result.status).toBe("rotated");
  });

  it("should leave plaintext untouched", () => {
    expect(rotateValue("plain-password", OLD, NEW)).toEqual({ status: "plaintext" });
  });

  it.each([null, undefined, ""])("should report %p as empty", (value) => {
    expect(rotateValue(value, OLD, NEW)).toEqual({ status: "empty" });
  });

  it("should report a wrong old secret as undecryptable", () => {
    expect(rotateValue(encrypt("x", "z".repeat(32)), OLD, NEW)).toEqual({
      status: "undecryptable",
    });
  });

  it("should report a tampered value as undecryptable", () => {
    const value = encrypt("x", OLD).split(":");
    value[4] = Buffer.from("tampered").toString("base64");
    expect(rotateValue(value.join(":"), OLD, NEW).status).toBe("undecryptable");
  });
});

describe("planRotation", () => {
  const items = () => [
    { table: "User", id: "u1", field: "totpSecret", value: encrypt("a", OLD) },
    { table: "User", id: "u2", field: "totpSecret", value: encrypt("b", OLD) },
    { table: "OAuthProvider", id: "p1", field: "clientSecret", value: encrypt("c", OLD) },
    { table: "Settings", id: 1, field: "smtpPassword", value: "plain" },
    { table: "Settings", id: 1, field: "webhookSecret", value: null },
  ];

  it("should plan updates for encrypted values and count the rest", () => {
    const plan = planRotation(items(), OLD, NEW);
    expect(plan.aborted).toBe(false);
    expect(plan.updates).toHaveLength(3);
    expect(plan.counts["User.totpSecret"].rotated).toBe(2);
    expect(plan.counts["Settings.smtpPassword"].plaintext).toBe(1);
    expect(plan.counts["Settings.webhookSecret"].empty).toBe(1);
    for (const update of plan.updates) expect(decrypt(update.value, NEW)).toBeTruthy();
  });

  it("should plan nothing for an empty database", () => {
    expect(planRotation([], OLD, NEW)).toEqual({ updates: [], counts: {}, aborted: false });
  });

  it("should abort with no updates when the old secret is wrong", () => {
    const plan = planRotation(items(), "w".repeat(32), NEW);
    expect(plan.aborted).toBe(true);
    expect(plan.updates).toEqual([]);
    expect(plan.counts["User.totpSecret"].undecryptable).toBe(2);
  });

  it("should abort when a single value fails among good ones", () => {
    const list = [
      ...items(),
      { table: "User", id: "u3", field: "totpSecret", value: encrypt("d", "z".repeat(32)) },
    ];
    const plan = planRotation(list, OLD, NEW);
    expect(plan.aborted).toBe(true);
    expect(plan.updates).toEqual([]);
  });

  it("should rotate the decryptable values with skipUndecryptable", () => {
    const list = [
      ...items(),
      { table: "User", id: "u3", field: "totpSecret", value: encrypt("d", "z".repeat(32)) },
    ];
    const plan = planRotation(list, OLD, NEW, { skipUndecryptable: true });
    expect(plan.aborted).toBe(false);
    expect(plan.updates).toHaveLength(3);
    expect(plan.counts["User.totpSecret"].undecryptable).toBe(1);
  });

  it("should not mutate its input (dry run writes nothing)", () => {
    const list = items();
    const snapshot = JSON.stringify(list);
    planRotation(list, OLD, NEW);
    expect(JSON.stringify(list)).toBe(snapshot);
  });
});
