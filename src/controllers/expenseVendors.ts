import { Request, Response } from 'express';
import ExpenseVendor, { EXPENSE_VENDOR_STATUSES } from '../models/ExpenseVendor';
import Expense from '../models/Expense';

async function nextVendorCode(workspaceId: string): Promise<string> {
  // Bounded retry against the unique index rather than a separate counter
  // collection — matches the low-write-contention assumption already made
  // elsewhere in this codebase (e.g. Client duplicate detection).
  for (let attempt = 0; attempt < 5; attempt++) {
    const count = await ExpenseVendor.countDocuments({ workspaceId });
    const code = `VEN-${String(count + 1 + attempt).padStart(6, '0')}`;
    const exists = await ExpenseVendor.exists({ workspaceId, vendorCode: code });
    if (!exists) return code;
  }
  return `VEN-${Date.now()}`;
}

export async function createVendor(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { name, contactName, email, phone, address, gstin, taxId, bankDetails, category, notes } = req.body;

    if (!name || !String(name).trim()) {
      res.status(400).json({ message: 'name is required' });
      return;
    }

    const existing = await ExpenseVendor.findOne({ workspaceId, name: String(name).trim(), isDeleted: false }).lean();
    if (existing) {
      res.status(200).json({ message: 'A vendor with this name already exists', duplicate: true, existingVendor: existing });
      return;
    }

    const vendorCode = await nextVendorCode(String(workspaceId));

    const vendor = await ExpenseVendor.create({
      workspaceId, name: String(name).trim(), vendorCode,
      contactName, email, phone, address, gstin, taxId,
      bankDetails: bankDetails || {}, category, notes,
      status: 'Active',
    });

    res.status(201).json({ message: 'Vendor created', vendor });
  } catch (err: any) {
    if (err?.code === 11000) {
      res.status(409).json({ message: 'A vendor with this name or code already exists' });
      return;
    }
    console.error('[expenseVendors/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function listVendors(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { q, status, category } = req.query;

    const filter: Record<string, any> = { workspaceId, isDeleted: false };
    if (status) {
      if (!EXPENSE_VENDOR_STATUSES.includes(String(status) as any)) {
        res.status(400).json({ message: `status must be one of: ${EXPENSE_VENDOR_STATUSES.join(', ')}` });
        return;
      }
      filter.status = status;
    }
    if (category) filter.category = new RegExp(String(category), 'i');
    if (q) {
      filter.$or = [
        { name: new RegExp(String(q), 'i') },
        { contactName: new RegExp(String(q), 'i') },
        { email: new RegExp(String(q), 'i') },
        { vendorCode: new RegExp(String(q), 'i') },
      ];
    }

    const vendors = await ExpenseVendor.find(filter).sort({ name: 1 }).lean();
    res.json({ total: vendors.length, vendors });
  } catch (err) {
    console.error('[expenseVendors/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getVendor(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const vendor = await ExpenseVendor.findOne({ _id: req.params.id, workspaceId, isDeleted: false }).lean();
    if (!vendor) { res.status(404).json({ message: 'Vendor not found' }); return; }

    // Vendor expense history (handover doc §15) — recent 50, newest first.
    const expenses = await Expense.find({ workspaceId, vendorId: vendor._id, isDeleted: false })
      .select('expenseNumber expenseDate description totalAmount status paymentStatus')
      .sort({ expenseDate: -1 })
      .limit(50)
      .lean();

    res.json({ vendor, expenses });
  } catch (err) {
    console.error('[expenseVendors/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function updateVendor(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const vendor = await ExpenseVendor.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!vendor) { res.status(404).json({ message: 'Vendor not found' }); return; }

    const { name, contactName, email, phone, address, gstin, taxId, bankDetails, category, status, notes } = req.body;
    if (name != null && String(name).trim()) vendor.name = String(name).trim();
    if (contactName != null) vendor.contactName = contactName;
    if (email != null) vendor.email = email;
    if (phone != null) vendor.phone = phone;
    if (address != null) vendor.address = address;
    if (gstin != null) vendor.gstin = gstin;
    if (taxId != null) vendor.taxId = taxId;
    if (bankDetails != null) vendor.bankDetails = { ...vendor.bankDetails, ...bankDetails };
    if (category != null) vendor.category = category;
    if (notes != null) vendor.notes = notes;
    if (status != null) {
      if (!EXPENSE_VENDOR_STATUSES.includes(status)) {
        res.status(400).json({ message: `status must be one of: ${EXPENSE_VENDOR_STATUSES.join(', ')}` });
        return;
      }
      vendor.status = status;
    }

    await vendor.save();
    res.json({ message: 'Vendor updated', vendor });
  } catch (err: any) {
    if (err?.code === 11000) {
      res.status(409).json({ message: 'A vendor with this name already exists' });
      return;
    }
    console.error('[expenseVendors/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function deleteVendor(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const vendor = await ExpenseVendor.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!vendor) { res.status(404).json({ message: 'Vendor not found' }); return; }

    const inUse = await Expense.exists({ workspaceId, vendorId: vendor._id, isDeleted: false });
    if (inUse) {
      res.status(409).json({ message: 'This vendor is used by existing expenses — set it Inactive instead of deleting' });
      return;
    }

    vendor.isDeleted = true;
    vendor.deletedAt = new Date();
    await vendor.save();
    res.json({ message: 'Vendor deleted' });
  } catch (err) {
    console.error('[expenseVendors/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
