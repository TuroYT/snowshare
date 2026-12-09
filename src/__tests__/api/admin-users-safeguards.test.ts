/**
 * @jest-environment node
 */

jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth", () => ({ authOptions: {} }));
jest.mock("@/lib/security", () => ({ hashPassword: jest.fn() }));
jest.mock("@/lib/password-reset", () => ({ revokePasswordResetTokens: jest.fn() }));
jest.mock("@/lib/storage", () => ({ deleteShareFiles: jest.fn() }));
jest.mock("@/lib/webhooks", () => ({ emitShareEvent: jest.fn() }));
jest.mock("@/lib/i18n-server", () => ({
  detectLocale: jest.fn(() => "en"),
  translate: jest.fn((_l: string, key: string) => key),
}));

const tx = {
  user: { findUnique: jest.fn(), count: jest.fn(), update: jest.fn(), delete: jest.fn() },
  share: { findMany: jest.fn(), deleteMany: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: jest.fn() },
    $transaction: jest.fn(),
  },
}));

import { PATCH } from "@/app/api/admin/users/route";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { deleteShareFiles } from "@/lib/storage";
import { NextRequest } from "next/server";

function patch(body: object) {
  return new NextRequest("http://localhost/api/admin/users", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("PATCH /api/admin/users safeguards", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: "admin-1" } });
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ id: "admin-1", isAdmin: true });
    (prisma.$transaction as jest.Mock).mockImplementation((fn) => fn(tx));
    tx.user.findUnique.mockResolvedValue({ isAdmin: true });
    tx.share.findMany.mockResolvedValue([]);
  });

  it("refuses to demote the last admin", async () => {
    tx.user.count.mockResolvedValue(0);
    const res = await PATCH(patch({ userId: "admin-2", action: "demote" }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("LAST_ADMIN");
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it("counts only the other admins (exact limit: one other admin is enough)", async () => {
    tx.user.count.mockResolvedValue(1);
    const res = await PATCH(patch({ userId: "admin-2", action: "demote" }));
    expect(res.status).toBe(200);
    expect(tx.user.count).toHaveBeenCalledWith({
      where: { isAdmin: true, id: { not: "admin-2" } },
    });
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: "admin-2" },
      data: { isAdmin: false },
    });
  });

  it("demotes a non-admin without counting admins", async () => {
    tx.user.findUnique.mockResolvedValue({ isAdmin: false });
    const res = await PATCH(patch({ userId: "u2", action: "demote" }));
    expect(res.status).toBe(200);
    expect(tx.user.count).not.toHaveBeenCalled();
  });

  it("runs the guard in a serializable transaction", async () => {
    tx.user.count.mockResolvedValue(1);
    await PATCH(patch({ userId: "admin-2", action: "demote" }));
    expect((prisma.$transaction as jest.Mock).mock.calls[0][1]).toMatchObject({
      isolationLevel: "Serializable",
    });
  });

  it("retries after a serialization conflict and then sees the fresh count", async () => {
    tx.user.count.mockResolvedValue(0);
    (prisma.$transaction as jest.Mock)
      .mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "P2034" }))
      .mockImplementation((fn) => fn(tx));
    const res = await PATCH(patch({ userId: "admin-2", action: "demote" }));
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(409);
  });

  it("gives up with a 500 when conflicts persist", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    (prisma.$transaction as jest.Mock).mockRejectedValue(
      Object.assign(new Error("conflict"), { code: "P2034" })
    );
    const res = await PATCH(patch({ userId: "admin-2", action: "demote" }));
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    expect(res.status).toBe(500);
  });

  it("refuses to delete the last admin and keeps their shares", async () => {
    tx.user.count.mockResolvedValue(0);
    const res = await PATCH(patch({ userId: "admin-2", action: "delete" }));
    expect(res.status).toBe(409);
    expect(tx.share.deleteMany).not.toHaveBeenCalled();
    expect(tx.user.delete).not.toHaveBeenCalled();
    expect(deleteShareFiles).not.toHaveBeenCalled();
  });

  it("returns 404 when the user to delete does not exist", async () => {
    tx.user.findUnique.mockResolvedValue(null);
    const res = await PATCH(patch({ userId: "ghost", action: "delete" }));
    expect(res.status).toBe(404);
  });

  it("deletes the shares of a deleted user, then their stored files", async () => {
    tx.user.findUnique.mockResolvedValue({ isAdmin: false });
    const shares = [
      { id: "s1", filePath: "s1_a.txt", files: [] },
      { id: "s2", filePath: null, files: [{ filePath: "s2_b.txt" }, { filePath: "s2_c.txt" }] },
    ];
    tx.share.findMany.mockResolvedValue(shares);
    const order: string[] = [];
    tx.share.deleteMany.mockImplementation(async () => void order.push("rows"));
    tx.user.delete.mockImplementation(async () => void order.push("user"));
    (deleteShareFiles as jest.Mock).mockImplementation(async () => void order.push("files"));

    const res = await PATCH(patch({ userId: "u2", action: "delete" }));
    expect(res.status).toBe(200);
    expect(tx.share.deleteMany).toHaveBeenCalledWith({ where: { ownerId: "u2" } });
    expect(deleteShareFiles).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["rows", "user", "files", "files"]);
  });

  it("deletes a user without shares and does not touch storage", async () => {
    tx.user.findUnique.mockResolvedValue({ isAdmin: false });
    const res = await PATCH(patch({ userId: "u2", action: "delete" }));
    expect(res.status).toBe(200);
    expect(deleteShareFiles).not.toHaveBeenCalled();
  });

  it("still succeeds when removing stored files fails after the DB commit", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    tx.user.findUnique.mockResolvedValue({ isAdmin: false });
    tx.share.findMany.mockResolvedValue([
      { id: "s1", filePath: "a", files: [] },
      { id: "s2", filePath: "b", files: [] },
    ]);
    (deleteShareFiles as jest.Mock).mockRejectedValueOnce(new Error("disk")).mockResolvedValue([]);
    const res = await PATCH(patch({ userId: "u2", action: "delete" }));
    expect(res.status).toBe(200);
    expect(deleteShareFiles).toHaveBeenCalledTimes(2);
  });

  it("does not delete anything when the transaction fails", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    (prisma.$transaction as jest.Mock).mockRejectedValue(new Error("db down"));
    const res = await PATCH(patch({ userId: "u2", action: "delete" }));
    expect(res.status).toBe(500);
    expect(deleteShareFiles).not.toHaveBeenCalled();
  });

  it("still forbids deleting yourself", async () => {
    const res = await PATCH(patch({ userId: "admin-1", action: "delete" }));
    expect(res.status).toBe(403);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
