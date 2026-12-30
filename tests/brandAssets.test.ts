import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import express from "express";
import jwt from "jsonwebtoken";
import * as rules from "../src/services/brandAssetRules";
import { moduleForPath } from "../src/config/billingModules";

test("brand validation enforces colors, links, categories, sizes and genuine file signatures", () => {
  assert.throws(() =>
    rules.profile({
      brandName: "Brand",
      colors: [{ id: "x", name: "Gold", hex: "red" }],
    }),
  );
  assert.throws(() =>
    rules.profile({
      brandName: "Brand",
      referenceLinks: [{ id: "x", title: "Bad", url: "javascript:alert(1)" }],
    }),
  );
  assert.throws(() => rules.filePolicy("logo.html", "text/html", 10));
  assert.throws(() =>
    rules.filePolicy("logo.png", "image/png", 26 * 1024 * 1024),
  );
  assert.throws(() => rules.filePolicy("logo.png", "image/png", 20, "Font"));
  assert.throws(() =>
    rules.checkHeader("image/png", Buffer.from("<script>bad</script>")),
  );
  rules.checkHeader(
    "image/png",
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  );
  rules.checkHeader("font/woff2", Buffer.from("wOF2"));
  assert.equal(moduleForPath("/api/brand-assets/kits"), "clients"); // brand assets belong to the Clients module
  assert.equal(moduleForPath("/api/client-documents"), "finance");
});

test(
  "Brand Assets transactional API and protected storage",
  { skip: !process.env.TEST_MONGO_URI },
  async (t) => {
    await mongoose.connect(process.env.TEST_MONGO_URI!);
    t.after(() => mongoose.disconnect());
    const { initializeBrandAssets, BrandAssetEvent, BrandAssetOperation } =
      await import("../src/models/BrandAssetEvent");
    const { BrandKit, BrandKitRevision } =
      await import("../src/models/BrandKit");
    const { BrandAsset, BrandAssetVersion } =
      await import("../src/models/BrandAsset");
    const { BrandAssetUpload } = await import("../src/models/BrandAssetUpload");
    const FileAsset = (await import("../src/models/FileAsset")).default;
    const Client = (await import("../src/models/Client")).default;
    const Member = (await import("../src/models/TeamMember")).default;
    const Role = (await import("../src/models/Role")).default;
    await initializeBrandAssets();
    await Member.init();
    await Role.init();
    const objects = new Map<
      string,
      { sizeBytes: number; contentType: string; etag: string; header: Buffer }
    >();
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const s3 = require("../src/services/s3Service");
    Object.assign(s3, {
      getBucketName: () => "test-private",
      getPresignedUploadUrl: async ({ key }: any) =>
        `https://upload.example.test/${encodeURIComponent(key)}`,
      headObject: async (key: string) => objects.get(key) || null,
      readObjectHeader: async (key: string) => objects.get(key)!.header,
      sealBrandAssetObject: async (
        source: string,
        target: string,
        etag: string,
      ) => {
        assert.equal(objects.get(source)?.etag, etag);
        objects.set(target, { ...objects.get(source)! });
      },
      getBrandAssetReadUrl: async (
        key: string,
        name: string,
        mime: string,
        preview: boolean,
      ) => {
        assert.ok(objects.has(key));
        return `https://download.example.test/${encodeURIComponent(name)}?preview=${preview}`;
      },
      deleteObject: async (key: string) => {
        objects.delete(key);
      },
    });
    const owner = new mongoose.Types.ObjectId(),
      foreign = new mongoose.Types.ObjectId(),
      memberId = new mongoose.Types.ObjectId(),
      roleId = new mongoose.Types.ObjectId();
    await Role.collection.insertOne({
      _id: roleId,
      workspaceId: owner,
      name: "Reader",
      accessLevel: "Executive",
    } as any);
    await Member.collection.insertOne({
      _id: memberId,
      invitedBy: owner,
      status: "active",
      isDeleted: false,
      role: roleId,
      permissions: [
        {
          module: "brandAssets",
          permission: {
            read: true,
            write: false,
            update: false,
            delete: false,
          },
        },
      ],
    } as any);
    const client = await Client.create({
      workspaceId: owner,
      companyName: "Brand Client",
      companyNameKey: "brand client",
    });
    const foreignClient = await Client.create({
      workspaceId: foreign,
      companyName: "Other Workspace",
      companyNameKey: "other workspace",
    });
    const app = express();
    app.use(express.json());
    app.use(
      "/api/brand-assets",
      (await import("../src/routes/brandAssets")).default,
    );
    app.use("/api/files", (await import("../src/routes/files")).default);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", r));
    t.after(
      () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))),
    );
    const url = `http://127.0.0.1:${(server.address() as any).port}`;
    const token = (id: any, member = false) =>
      jwt.sign(
        {
          id: String(id),
          accountType: member ? "member" : "owner",
          ...(member ? { invitedBy: String(owner) } : {}),
        },
        process.env.JWT_SECRET!,
      );
    const ownerToken = token(owner),
      otherToken = token(foreign),
      readerToken = token(memberId, true);
    let counter = 0,
      kitId = "",
      assetId = "";
    async function call(
      method: string,
      path: string,
      body?: any,
      status = 200,
      auth = ownerToken,
      key?: string,
    ) {
      const res = await fetch(
        url + (path.startsWith("/api/") ? path : "/api/brand-assets" + path),
        {
          method,
          headers: {
            Authorization: "Bearer " + auth,
            "Content-Type": "application/json",
            "Idempotency-Key": key || `test-${++counter}`,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
      );
      const data: any = await res.json();
      assert.equal(res.status, status, JSON.stringify(data));
      return data;
    }
    const getKit = () => call("GET", `/kits/${kitId}`);
    const getAsset = () => call("GET", `/kits/${kitId}/assets/${assetId}`);
    const prof = (k: any, over: any = {}) => ({
      ...Object.fromEntries(rules.profileKeys.map((key) => [key, k[key]])),
      expectedKitRevision: k.revision,
      ...over,
    });
    async function addFile(
      replace = false,
      mime = "image/png",
      name = "logo.png",
    ) {
      const k = await getKit(),
        a = replace ? await getAsset() : null;
      const u = await call("POST", `/kits/${kitId}/uploads`, {
        category: "Logo",
        fileName: name,
        mimeType: mime,
        sizeBytes: 8,
        expectedKitRevision: k.revision,
        ...(a ? { assetId, expectedAssetRevision: a.revision } : {}),
      });
      const doc: any = await BrandAssetUpload.findById(u.uploadId);
      objects.set(doc.temporaryKey, {
        sizeBytes: 8,
        contentType: mime,
        etag: '"test-etag"',
        header:
          mime === "image/svg+xml"
            ? Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
            : png,
      });
      await call("POST", `/kits/${kitId}/uploads/${u.uploadId}/confirm`, {});
      const body = {
        uploadId: u.uploadId,
        expectedKitRevision: k.revision,
        changeNote: replace ? "Replacement logo" : "Initial logo",
        ...(a
          ? { expectedAssetRevision: a.revision }
          : {
              title: name,
              category: "Logo",
              variation: "Primary",
              tags: ["brand"],
            }),
      };
      const path = `/kits/${kitId}/assets${replace ? `/${assetId}/versions` : ""}`;
      const result = await call(
        "POST",
        path,
        body,
        201,
        ownerToken,
        "attach-" + u.uploadId,
      );
      await call("POST", path, body, 201, ownerToken, "attach-" + u.uploadId);
      return { result, upload: doc };
    }
    let initialRevision: any, firstVersion: any, firstFile: any;
    await t.test(
      "create, idempotent replay, one kit per client and workspace boundaries",
      async () => {
        const result = await call(
          "POST",
          "/kits",
          { clientId: String(client._id) },
          201,
          ownerToken,
          "create-kit",
        );
        kitId = result.kitId;
        const replay = await call(
          "POST",
          "/kits",
          { clientId: String(client._id) },
          201,
          ownerToken,
          "create-kit",
        );
        assert.equal(replay.kitId, kitId);
        await call(
          "POST",
          "/kits",
          { clientId: String(client._id), brandName: "Changed" },
          409,
          ownerToken,
          "create-kit",
        );
        await call("POST", "/kits", { clientId: String(client._id) }, 409);
        await call("GET", `/kits/${kitId}`, undefined, 404, otherToken);
        await call(
          "POST",
          "/kits",
          { clientId: String(foreignClient._id) },
          404,
        );
        const picker = await call(
          "GET",
          "/clients",
          undefined,
          200,
          readerToken,
        );
        assert.equal(picker.items.length, 1);
        assert.deepEqual(Object.keys(picker.items[0]).sort(), [
          "_id",
          "companyName",
          "kitId",
        ]);
        await call(
          "POST",
          "/kits",
          { clientId: String(client._id) },
          403,
          readerToken,
        );
      },
    );
    await t.test(
      "profile snapshots retain exact colors and stale/concurrent writes do not overwrite",
      async () => {
        let k = await getKit();
        await call(
          "PUT",
          `/kits/${kitId}/profile`,
          prof(k, {
            colors: [
              { id: "gold", name: "Gold", hex: "#d4af37", role: "Primary" },
            ],
          }),
        );
        await call(
          "PUT",
          `/kits/${kitId}/profile`,
          prof(k, { brandName: "Stale" }),
          409,
        );
        k = await getKit();
        const outcomes = await Promise.allSettled([
          call("PUT", `/kits/${kitId}/profile`, prof(k, { brandName: "A" })),
          call("PUT", `/kits/${kitId}/profile`, prof(k, { brandName: "B" })),
        ]);
        assert.equal(
          outcomes.filter((o) => o.status === "fulfilled").length,
          1,
        );
        k = await getKit();
        assert.equal(k.colors[0].hex, "#D4AF37");
      },
    );
    await t.test(
      "private verified uploads attach once; generic file endpoints cannot bypass feature rules",
      async () => {
        const { result, upload } = await addFile();
        assetId = result.assetId;
        firstVersion = result.versionId;
        const a = await getAsset();
        assert.equal(a.currentVersion.status, "Draft");
        assert.equal(a.currentVersion.versionNumber, 1);
        firstFile = await FileAsset.findById(
          (await BrandAssetVersion.findById(firstVersion))!.fileId,
        );
        assert.notEqual(firstFile.key, upload.temporaryKey);
        await call("GET", `/api/files/${firstFile._id}/url`, undefined, 403);
        await call("POST", `/api/files/${firstFile._id}/confirm`, {}, 403);
        await call("DELETE", `/api/files/${firstFile._id}`, {}, 403);
        await call(
          "POST",
          "/api/files/upload-url",
          {
            module: "brandAsset",
            fileName: "bad.svg",
            mimeType: "image/svg+xml",
            sizeBytes: 8,
          },
          403,
        );
        const files = await call("GET", "/api/files");
        assert.ok(
          !files.files.some((f: any) => f._id === String(firstFile._id)),
        );
        await call(
          "GET",
          `/kits/${kitId}/assets/${assetId}/versions/${firstVersion}/url`,
        );
        await call(
          "GET",
          `/kits/${kitId}/assets/${assetId}/versions/${firstVersion}/url`,
          undefined,
          404,
          otherToken,
        );
        assert.equal(await BrandAssetVersion.countDocuments({ assetId }), 1);
      },
    );
    await t.test(
      "approval and primary selection, replacement resets Draft and preserves old bytes",
      async () => {
        let k = await getKit(),
          a = await getAsset();
        await call("POST", `/kits/${kitId}/assets/${assetId}/status`, {
          expectedKitRevision: k.revision,
          expectedAssetRevision: a.revision,
          versionId: firstVersion,
          status: "Approved",
        });
        k = await getKit();
        await call(
          "PUT",
          `/kits/${kitId}/profile`,
          prof(k, { primaryLogoAssetId: assetId }),
        );
        k = await getKit();
        initialRevision = k.currentRevisionId;
        await addFile(true);
        a = await getAsset();
        k = await getKit();
        assert.equal(a.currentVersion.versionNumber, 2);
        assert.equal(a.currentVersion.status, "Draft");
        assert.equal(k.primaryLogoAssetId, null);
        assert.ok(objects.has(firstFile.key));
        assert.equal(await BrandAssetVersion.countDocuments({ assetId }), 2);
      },
    );
    await t.test(
      "history restore creates a new revision and never resurrects deprecated approval",
      async () => {
        await BrandAssetVersion.updateOne(
          { _id: firstVersion },
          { $set: { status: "Deprecated" } },
        );
        let k = await getKit();
        const before = k.revision;
        await call(
          "POST",
          `/kits/${kitId}/history/${initialRevision}/restore`,
          {
            expectedKitRevision: k.revision,
            changeNote: "Restore old content",
          },
        );
        const a = await getAsset();
        k = await getKit();
        assert.equal(k.revision, before + 1);
        assert.equal(a.currentVersion.versionNumber, 1);
        assert.equal(a.currentVersion.status, "Deprecated");
        assert.equal(k.primaryLogoAssetId, null);
        await addFile(true);
        assert.equal((await getAsset()).currentVersion.versionNumber, 3);
        assert.ok(await BrandKitRevision.exists({ _id: initialRevision }));
      },
    );
    await t.test(
      "SVG stays download-only, mismatch fails and cleanup keeps every attached historical file",
      async () => {
        const { result } = await addFile(false, "image/svg+xml", "vector.svg");
        await call(
          "GET",
          `/kits/${kitId}/assets/${result.assetId}/versions/${result.versionId}/url?preview=true`,
          undefined,
          400,
        );
        await call(
          "GET",
          `/kits/${kitId}/assets/${result.assetId}/versions/${result.versionId}/url`,
        );
        await BrandAssetUpload.updateMany(
          {},
          {
            $set: {
              createdAt: new Date(Date.now() - 2 * 86400000),
              expiresAt: new Date(Date.now() - 86400000),
            },
          },
        );
        const orphan = await BrandAssetUpload.create({
          workspaceId: owner,
          kitId,
          fileId: new mongoose.Types.ObjectId(),
          temporaryKey: "orphan",
          state: "Confirmed",
          createdAt: new Date(Date.now() - 2 * 86400000),
          expiresAt: new Date(Date.now() - 86400000),
        });
        objects.set("orphan", {
          sizeBytes: 8,
          contentType: "image/png",
          etag: "x",
          header: png,
        });
        const cleanup = (await import("../src/jobs/brandAssetCleanup"))
          .runBrandAssetCleanup;
        await Promise.all([cleanup(), cleanup()]);
        assert.ok(!objects.has("orphan"));
        assert.ok(objects.has(firstFile.key));
        assert.equal(
          (await BrandAssetUpload.findById(orphan._id))!.state,
          "Expired",
        );
      },
    );
    await t.test(
      "archive/restore and client deletion preserve history while blocking unavailable access",
      async () => {
        let k = await getKit();
        await call("POST", `/kits/${kitId}/archive`, {
          expectedKitRevision: k.revision,
        });
        k = await getKit();
        await call("PUT", `/kits/${kitId}/profile`, prof(k), 409);
        await call("POST", `/kits/${kitId}/restore`, {
          expectedKitRevision: k.revision,
        });
        await Client.updateOne(
          { _id: client._id },
          { $set: { isDeleted: true } },
        );
        await call("GET", `/kits/${kitId}`, undefined, 404);
        await call(
          "GET",
          `/kits/${kitId}/assets/${assetId}/versions/${firstVersion}/url`,
          undefined,
          404,
        );
        assert.equal((await call("GET", "/kits")).total, 0);
        assert.ok(await BrandKitRevision.countDocuments({ kitId }));
        await Client.updateOne(
          { _id: client._id },
          { $set: { isDeleted: false } },
        );
        await Member.updateOne(
          { _id: memberId },
          { $set: { status: "suspended" } },
        );
        await call("GET", `/kits/${kitId}`, undefined, 403, readerToken);
        assert.ok(await BrandAssetEvent.countDocuments({ kitId }));
        assert.ok(
          await BrandAssetOperation.countDocuments({ workspaceId: owner }),
        );
      },
    );
  },
);
