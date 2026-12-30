#!/usr/bin/env node
// Run from backend root AFTER stopping every backend/worker instance.
require("dotenv").config();
const mongoose = require("mongoose");
const args = process.argv.slice(2),
  workspace = args[args.indexOf("--workspace") + 1];
(async () => {
  if (
    !args.includes("--workspace") ||
    !mongoose.isValidObjectId(workspace) ||
    !args.includes("--confirm-workers-stopped")
  )
    throw new Error(
      "Stop ALL backend/worker instances, then run: node scripts/recover_field_sales_lock.cjs --workspace WORKSPACE_ID --confirm-workers-stopped",
    );
  if (!process.env.MONGO_URI)
    throw new Error(
      "MONGO_URI is required in the existing backend environment",
    );
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const locks = mongoose.connection.collection("fieldsalescoordinations"),
      id = new mongoose.Types.ObjectId(workspace);
    const row = await locks.findOne({ workspaceId: id });
    if (!row?.token) {
      console.log("No Field Sales lock needs recovery.");
      return;
    }
    const result = await locks.updateOne(
      { _id: row._id, token: row.token },
      {
        $set: { token: null },
        $unset: { acquiredAt: 1, processId: 1, workerScope: 1, processStart: 1 },
        $push: {
          recoveryHistory: {
            at: new Date(),
            previousToken: row.token,
            reason: "Operator confirmed all workers stopped",
          },
        },
      },
    );
    if (!result.modifiedCount)
      throw new Error("Lock changed; no recovery was performed.");
    console.log(
      "Field Sales coordination recovered. You may restart the backend. Business records were not changed.",
    );
  } finally {
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
