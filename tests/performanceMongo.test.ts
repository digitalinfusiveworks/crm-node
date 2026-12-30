import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
  PerformanceCycle as Cycle,
  PerformanceParticipant as Participant,
} from "../src/models/Performance";
const uri = process.env.TEST_MONGO_URI;
test(
  "performance persistence enforces enrollment uniqueness and optimistic revisions in an isolated database",
  { skip: !uri },
  async () => {
    const db = "performance_test_" + Date.now();
    await mongoose.connect(uri!, { dbName: db });
    try {
      await Participant.init();
      const workspaceId = new mongoose.Types.ObjectId(),
        cycleId = new mongoose.Types.ObjectId(),
        employeeId = new mongoose.Types.ObjectId();
      await Participant.create({
        workspaceId,
        cycleId,
        employeeId,
        employeeName: "Test employee",
      });
      await assert.rejects(
        () => Participant.create({ workspaceId, cycleId, employeeId }),
        (e: any) => e.code === 11000,
      );
      const a = await Participant.findOne({ workspaceId, cycleId, employeeId }),
        b = await Participant.findOne({ workspaceId, cycleId, employeeId });
      a.employeeName = "Revision A";
      await a.save();
      b.employeeName = "Stale revision";
      await assert.rejects(
        () => b.save(),
        (e: any) => e.name === "VersionError",
      );
      assert.equal(
        await Participant.countDocuments({
          workspaceId: new mongoose.Types.ObjectId(),
        }),
        0,
      );
    } finally {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  },
);
