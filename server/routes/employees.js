const router = require('express').Router();
const { Employee, PreviousEmployment, Master, HolidayCalendar, Organization, Counter, User, Session, Notification, AuditLog, LeaveRecord, FORMER } = require('../models');
const { blindIndex, encrypt, decrypt, maskAadhaar, maskPan } = require('../crypto');
const { limiters } = require('../ratelimit');
const { HttpError, bad, auth, allow, audit, onLeaving, isId, esc, paging } = require('../lib');
const { assertEnabled } = require('../entitlements');
const { chainFor } = require('./config');

router.use(auth);
router.use((req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)));

const ADMIN = ['super_admin', 'hr_admin'];
const ADDR = ['Address', 'City', 'State', 'Country', 'Pincode'];
const ADDR_FIELDS = ['current', 'permanent'].flatMap((p) => ADDR.map((a) => p + a));
// Everything else (ID, department, designation, business unit, type, managers, status, dates, DOB, gender) is HR-controlled
const SELF_EDITABLE = ['preferredName', 'personalEmail', 'mobile', 'alternatePhone', 'maritalStatus', 'bloodGroup', 'nationality', ...ADDR_FIELDS, 'permanentSameAsCurrent', 'emergencyContacts', 'profilePicture', 'aadhaar', 'pan'];
const TEXT = ['firstName', 'middleName', 'lastName', 'preferredName', 'nationality', ...ADDR_FIELDS.filter((f) => !f.endsWith('Pincode'))];
const DATES = ['dateOfBirth', 'dateOfJoining', 'confirmationDate'];
const MASTER_REFS = { departmentId: 'department', subDepartmentId: 'subDepartment', designationId: 'designation', jobLevelId: 'jobLevel', locationId: 'location', businessUnitId: 'businessUnit', employeeTypeId: 'employeeType' };
const PERSON_REFS = ['reportingManagerId', 'hrManagerId'];
const STATUSES = ['active', 'probation', 'notice_period', 'on_hold', 'inactive', 'resigned', 'terminated'];
const MARITAL = ['single', 'married', 'divorced', 'widowed', 'other'];
const BLOOD = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const PIN = /^[A-Za-z0-9 -]{3,10}$/;
const PHONE_ANY = /^\+?[\d\s-]{7,16}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^(\+91[\s-]?)?[6-9]\d{9}$/;
const PAN = /^[A-Z]{5}\d{4}[A-Z]$/;

// ---------- access rules ----------
const isSelf = (req, e) => String(req.user.employeeId) === String(e._id);
const canSeeSensitive = (req, e) => ADMIN.includes(req.role) || isSelf(req, e);
const canSeeEmployee = (req, e) => ADMIN.includes(req.role) || isSelf(req, e) || (req.role === 'manager' && String(e.reportingManagerId) === String(req.user.employeeId));
const canSeePrevious = (req, e) => ADMIN.includes(req.role) || isSelf(req, e);
const listScope = (req) => req.role === 'manager' ? { $or: [{ reportingManagerId: req.user.employeeId }, { _id: req.user.employeeId }] } : {};

// ---------- serialisation (never emits ciphertext or raw Aadhaar/PAN) ----------
const lookups = async (org) => {
  const [ms, cals] = await Promise.all([Master.find({ organizationId: org }).select('name').lean(), HolidayCalendar.find({ organizationId: org }).select('name').lean()]);
  return new Map([...ms, ...cals].map((m) => [String(m._id), m.name]));
};
const peopleNames = async (org, docs) => {
  const ids = [...new Set(docs.flatMap((d) => [d.reportingManagerId, d.hrManagerId]).filter(Boolean).map(String))];
  const ps = await Employee.find({ organizationId: org, _id: { $in: ids } }).select('firstName lastName employeeId').lean();
  return new Map(ps.map((p) => [String(p._id), { name: `${p.firstName} ${p.lastName}`, code: p.employeeId }]));
};
const view = (e, req, names, people, full) => {
  const o = {
    id: e._id, employeeId: e.employeeId, profilePicture: e.profilePicture,
    firstName: e.firstName, middleName: e.middleName, lastName: e.lastName, preferredName: e.preferredName,
    fullName: [e.firstName, e.middleName, e.lastName].filter(Boolean).join(' '),
    officialEmail: e.officialEmail, dateOfJoining: e.dateOfJoining, employmentStatus: e.employmentStatus,
    departmentId: e.departmentId, department: names.get(String(e.departmentId)),
    designationId: e.designationId, designation: names.get(String(e.designationId)),
    locationId: e.locationId, location: names.get(String(e.locationId)),
    reportingManagerId: e.reportingManagerId, manager: people.get(String(e.reportingManagerId))?.name,
  };
  if (!full) return o;
  Object.assign(o, {
    dateOfBirth: e.dateOfBirth, gender: e.gender, personalEmail: e.personalEmail, mobile: e.mobile, confirmationDate: e.confirmationDate,
    employeeTypeId: e.employeeTypeId, employeeType: names.get(String(e.employeeTypeId)),
    subDepartmentId: e.subDepartmentId, subDepartment: names.get(String(e.subDepartmentId)),
    jobLevelId: e.jobLevelId, jobLevel: names.get(String(e.jobLevelId)),
    holidayCalendarId: e.holidayCalendarId, holidayCalendar: names.get(String(e.holidayCalendarId)),
    businessUnitId: e.businessUnitId, businessUnit: names.get(String(e.businessUnitId)),
    hrManagerId: e.hrManagerId, hrManager: people.get(String(e.hrManagerId))?.name,
    maritalStatus: e.maritalStatus, bloodGroup: e.bloodGroup, nationality: e.nationality, alternatePhone: e.alternatePhone,
    ...Object.fromEntries(ADDR_FIELDS.map((f) => [f, e[f]])), permanentSameAsCurrent: !!e.permanentSameAsCurrent,
    emergencyContacts: (e.emergencyContacts || []).map((c) => ({ name: c.name, relationship: c.relationship, phone: c.phone, alternatePhone: c.alternatePhone, address: c.address })),
    canViewPrevious: canSeePrevious(req, e), canEdit: ADMIN.includes(req.role), canEditSelf: isSelf(req, e) && !ADMIN.includes(req.role),
  });
  // Aadhaar/PAN: the key is absent entirely for anyone not allowed to see them
  if (canSeeSensitive(req, e)) o.sensitive = { aadhaar: e.aadhaarHint ? maskAadhaar(e.aadhaarHint) : null, pan: e.panHint ? maskPan(e.panHint) : null };
  return o;
};

const find = async (req, idOrCode) => {
  const q = { organizationId: req.org, ...(isId(idOrCode) ? { _id: idOrCode } : { employeeId: String(idOrCode).toUpperCase() }) };
  const e = await Employee.findOne(q);
  // 404 (not 403) when out of scope, so IDs can't be probed
  if (!e || !canSeeEmployee(req, e)) throw new HttpError(404, 'Employee not found');
  return e;
};

// ---------- validation ----------
const parse = async (req, body, { partial, fields, current }) => {
  const errors = {}, data = {};
  const has = (k) => body[k] !== undefined && (!fields || fields.includes(k));
  const unchanged = (k) => current && String(current[k] ?? '') === String(body[k]);
  for (const k of TEXT) if (has(k)) data[k] = String(body[k] ?? '').trim();
  for (const k of ['firstName', 'lastName']) if (!partial && !data[k]) errors[k] = 'Required';
  for (const k of ['firstName', 'lastName']) if (has(k) && !data[k]) errors[k] = 'Required';
  for (const k of DATES) if (has(k)) {
    if (!body[k]) { data[k] = null; if (k === 'dateOfJoining') errors[k] = 'Required'; } else if (isNaN(new Date(body[k]))) errors[k] = 'Invalid date'; else data[k] = new Date(body[k]);
  }
  if (!partial && !body.dateOfJoining) errors.dateOfJoining = 'Required';
  if (has('gender') && body.gender) { if (['male', 'female', 'other'].includes(body.gender)) data.gender = body.gender; else errors.gender = 'Invalid'; }
  if (has('employmentStatus')) { if (STATUSES.includes(body.employmentStatus)) data.employmentStatus = body.employmentStatus; else errors.employmentStatus = 'Invalid'; }
  for (const k of ['officialEmail', 'personalEmail']) if (has(k)) {
    const v = String(body[k] || '').trim().toLowerCase();
    if (!v && k === 'officialEmail') errors[k] = 'Required'; else if (v && !EMAIL.test(v)) errors[k] = 'Invalid email'; else data[k] = v || undefined;
  }
  if (!partial && !body.officialEmail) errors.officialEmail = 'Required';
  for (const k of ['mobile', 'alternatePhone']) if (has(k)) {
    const v = String(body[k] || '').trim();
    if (v && !(k === 'mobile' ? PHONE : PHONE_ANY).test(v)) errors[k] = k === 'mobile' ? 'Enter a valid 10-digit Indian mobile number' : 'Enter a valid phone number'; else data[k] = v;
  }
  for (const [k, list] of [['maritalStatus', MARITAL], ['bloodGroup', BLOOD]]) if (has(k) && body[k]) { if (list.includes(body[k])) data[k] = body[k]; else errors[k] = 'Invalid'; } else if (has(k)) data[k] = undefined;
  for (const f of ADDR_FIELDS.filter((x) => x.endsWith('Pincode'))) if (has(f)) {
    const v = String(body[f] || '').trim();
    if (v && !PIN.test(v)) errors[f] = 'Invalid pincode'; else data[f] = v;
  }
  if (has('permanentSameAsCurrent')) data.permanentSameAsCurrent = body.permanentSameAsCurrent === true;
  // "same as current": the permanent address always mirrors the current one while the box is ticked
  if ('permanentSameAsCurrent' in data ? data.permanentSameAsCurrent : current?.permanentSameAsCurrent) {
    for (const a of ADDR) { const c = 'current' + a; if (c in data || current || 'permanentSameAsCurrent' in data) data['permanent' + a] = c in data ? data[c] : current?.[c]; }
  }
  if (has('emergencyContacts')) {
    const list = Array.isArray(body.emergencyContacts) ? body.emergencyContacts : null;
    const t = (x) => String(x ?? '').trim();
    if (!list || list.length > 5) errors.emergencyContacts = 'Provide up to 5 contacts';
    else {
      const out = list.map((c) => ({ name: t(c?.name), relationship: t(c?.relationship), phone: t(c?.phone), alternatePhone: t(c?.alternatePhone), address: t(c?.address) }));
      const i = out.findIndex((c) => !c.name || !PHONE_ANY.test(c.phone) || (c.alternatePhone && !PHONE_ANY.test(c.alternatePhone)));
      if (i >= 0) errors.emergencyContacts = `Contact ${i + 1}: a name and valid phone number are required`; else data.emergencyContacts = out;
    }
  }
  if (has('profilePicture')) {
    const v = body.profilePicture;
    if (v && (!/^data:image\/(png|jpe?g|webp);base64,/.test(v) || v.length > 400_000)) errors.profilePicture = 'Image must be PNG/JPG/WebP under ~300KB'; else data.profilePicture = v || undefined;
  }
  for (const [k, kind] of Object.entries(MASTER_REFS)) if (has(k)) {
    if (!body[k]) data[k] = undefined;
    // only configured options; a newly chosen one must be active (keeping an already-assigned inactive one is fine)
    else if (!isId(body[k]) || !(await Master.exists({ _id: body[k], organizationId: req.org, kind, ...(unchanged(k) ? {} : { active: true }) }))) errors[k] = 'Choose one of the configured options'; else data[k] = body[k];
  }
  if (has('holidayCalendarId')) {
    const k = 'holidayCalendarId';
    if (!body[k]) data[k] = undefined;
    else if (!isId(body[k]) || !(await HolidayCalendar.exists({ _id: body[k], organizationId: req.org, ...(unchanged(k) ? {} : { active: true }) }))) errors[k] = 'Choose one of the configured options'; else data[k] = body[k];
  }
  for (const k of PERSON_REFS) if (has(k)) {
    if (!body[k]) data[k] = undefined;
    else if (!isId(body[k]) || !(await Employee.exists({ _id: body[k], organizationId: req.org }))) errors[k] = 'Invalid selection'; else data[k] = body[k];
  }
  // A sub-department must belong to the employee's department
  const dept = 'departmentId' in data ? data.departmentId : current?.departmentId;
  const sub = 'subDepartmentId' in data ? data.subDepartmentId : current?.subDepartmentId;
  if (sub && !errors.subDepartmentId && !errors.departmentId && !(await Master.exists({ _id: sub, organizationId: req.org, parentId: dept }))) errors.subDepartmentId = 'Does not belong to the selected department';
  // Reporting lines must not loop back to the employee
  if (data.reportingManagerId && !errors.reportingManagerId && current && (await reportsTo(req.org, data.reportingManagerId, current._id))) {
    errors.reportingManagerId = String(data.reportingManagerId) === String(current._id) ? 'An employee cannot report to themselves' : 'This would create a circular reporting relationship';
  }
  // Sensitive: validated here, encrypted by the caller. Empty = leave unchanged.
  const sensitive = {};
  if (has('aadhaar') && body.aadhaar) {
    const v = String(body.aadhaar).replace(/[\s-]/g, '');
    if (!/^[2-9]\d{11}$/.test(v)) errors.aadhaar = 'Aadhaar must be 12 digits'; else sensitive.aadhaar = v;
  }
  if (has('pan') && body.pan) {
    const v = String(body.pan).trim().toUpperCase();
    if (!PAN.test(v)) errors.pan = 'PAN format: ABCDE1234F'; else sensitive.pan = v;
  }
  if (Object.keys(errors).length) throw bad(errors);
  return { data, sensitive };
};
// True if `start` is `target` or has `target` anywhere above them in the reporting line (the visited set also stops on pre-existing loops).
const reportsTo = async (org, start, target) => {
  const seen = new Set();
  for (let id = String(start); id && id !== 'undefined' && !seen.has(id); ) {
    if (id === String(target)) return true;
    seen.add(id);
    const m = await Employee.findOne({ _id: id, organizationId: org }).select('reportingManagerId').lean();
    id = m?.reportingManagerId && String(m.reportingManagerId);
  }
  return false;
};
const applySensitive = (doc, s) => {
  if (s.aadhaar) { doc.aadhaarEnc = encrypt(s.aadhaar); doc.aadhaarHint = s.aadhaar.slice(-4); doc.aadhaarIdx = blindIndex('aadhaar', s.aadhaar); }
  if (s.pan) { doc.panEnc = encrypt(s.pan); doc.panHint = s.pan.slice(5, 9); doc.panIdx = blindIndex('pan', s.pan); }
};
// Admins get a specific message; everyone else a generic one, so the check can't be used to probe who holds a number.
const checkUnique = async (req, sensitive, selfId) => {
  const errors = {};
  const msg = (what) => (ADMIN.includes(req.role) ? `This ${what} is already registered to another employee` : `This ${what} can't be used. Please contact HR.`);
  for (const [k, label] of [['aadhaar', 'Aadhaar number'], ['pan', 'PAN']]) {
    if (sensitive[k] && (await Employee.exists({ organizationId: req.org, [k + 'Idx']: blindIndex(k, sensitive[k]), ...(selfId && { _id: { $ne: selfId } }) }))) errors[k] = msg(label);
  }
  if (Object.keys(errors).length) throw bad(errors);
};
const dupSensitive = (e) => {
  const k = e.code === 11000 && ['aadhaarIdx', 'panIdx'].find((f) => e.keyPattern?.[f]);
  return k ? bad({ [k.replace('Idx', '')]: 'Already registered to another employee' }) : null;
};

// Employee IDs: <ORG CODE><4-digit sequence>, from an atomic per-org counter. Employees are never hard-deleted,
// so the existing count is a safe starting point the first time the counter is created.
const nextEmployeeId = async (org) => {
  const _id = `employee:${org._id}`;
  const start = await Employee.countDocuments({ organizationId: org._id });
  await Counter.updateOne({ _id }, { $setOnInsert: { seq: start } }, { upsert: true }).catch((e) => { if (e.code !== 11000) throw e; });
  const { seq } = await Counter.findOneAndUpdate({ _id }, { $inc: { seq: 1 } }, { returnDocument: 'after' });
  return `${org.code}${String(seq).padStart(4, '0')}`;
};

// The one place an employee record is created: next ID from the counter (retried if two requests collide), encrypted Aadhaar / PAN, unique-field errors.
// Used by POST / below and by the candidate -> employee conversion (Recruitment Phase 4).
const createEmployee = async (orgId, data, sensitive = {}) => {
  const org = await Organization.findById(orgId);
  for (let attempt = 0; ; attempt++) {
    try {
      const emp = new Employee({ ...data, organizationId: orgId, employeeId: await nextEmployeeId(org) }); // never taken from the request
      applySensitive(emp, sensitive);
      await emp.save();
      return emp;
    } catch (e) {
      if (dupSensitive(e)) throw dupSensitive(e);
      if (e.code === 11000 && e.keyPattern?.officialEmail) throw bad({ officialEmail: 'Already in use' });
      if (e.code !== 11000 || attempt >= 3) throw e;
    }
  }
};

// ---------- employees ----------
// Shared by the list and the export. Searching is done in the database: names/IDs/emails via the indexed search text, and
// department / designation / location / manager names by resolving them to ids first. Former employees are hidden unless asked for.
const listFilter = async (req) => {
  const { q, departmentId, designationId, locationId, businessUnitId, employeeTypeId, managerId, status } = req.query;
  const filter = { organizationId: req.org, ...listScope(req) };
  for (const [k, v] of Object.entries({ departmentId, designationId, locationId, businessUnitId, employeeTypeId })) if (v) { if (!isId(v)) throw bad({ [k]: 'Invalid' }); filter[k] = v; }
  if (managerId) { if (!isId(managerId)) throw bad({ managerId: 'Invalid' }); filter.reportingManagerId = managerId; }
  if (!status) filter.employmentStatus = { $nin: FORMER };
  else if (status === 'exited') filter.employmentStatus = { $in: FORMER };
  else if (status === 'onleave') {
    await assertEnabled(req.org, 'leave', { req, source: 'api', detail: 'GET /employees?status=onleave' });
    filter.employmentStatus = { $nin: FORMER };
    filter._id = { $in: await LeaveRecord.distinct('employee', { organizationId: req.org, date: new Date(new Date().toISOString().slice(0, 10)) }) };
  } else if (status !== 'all') { if (!STATUSES.includes(status)) throw bad({ status: 'Invalid' }); filter.employmentStatus = status; }
  const term = String(q || '').trim().toLowerCase().slice(0, 100);
  if (term) {
    const rx = esc(term);
    const [masters, managers] = await Promise.all([
      Master.find({ organizationId: req.org, kind: { $in: ['department', 'designation', 'location'] }, name: { $regex: rx, $options: 'i' } }).select('kind').lean(),
      Employee.find({ organizationId: req.org, searchText: { $regex: rx } }).select('_id').limit(200).lean(),
    ]);
    const or = [{ searchText: { $regex: rx } }];
    if (ADMIN.includes(req.role)) or.push({ contactText: { $regex: rx } }); // personal email / phone are not searchable by managers
    for (const [kind, field] of [['department', 'departmentId'], ['designation', 'designationId'], ['location', 'locationId']]) {
      const ids = masters.filter((m) => m.kind === kind).map((m) => m._id);
      if (ids.length) or.push({ [field]: { $in: ids } });
    }
    if (managers.length && !/[\d@]/.test(term)) or.push({ reportingManagerId: { $in: managers.map((m) => m._id) } });
    filter.$and = [{ $or: or }];
  }
  return filter;
};

router.get('/', allow('super_admin', 'hr_admin', 'manager'), async (req, res) => {
  const filter = await listFilter(req);
  const { limit, page, skip } = paging(req.query);
  const [items, total, names] = await Promise.all([
    Employee.find(filter).sort({ employeeId: 1 }).skip(skip).limit(limit).lean(), Employee.countDocuments(filter), lookups(req.org),
  ]);
  const people = await peopleNames(req.org, items);
  res.json({ items: items.map((e) => view(e, req, names, people)), total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});

// Headline counts for the list page (within the caller's scope). On leave = has a leave record for today (UTC day).
router.get('/stats', allow('super_admin', 'hr_admin', 'manager'), async (req, res) => {
  const base = { organizationId: req.org, ...listScope(req) };
  const today = new Date(new Date().toISOString().slice(0, 10));
  const [total, active, exited, leaves] = await Promise.all([
    Employee.countDocuments(base), Employee.countDocuments({ ...base, employmentStatus: 'active' }),
    Employee.countDocuments({ ...base, employmentStatus: { $in: FORMER } }),
    LeaveRecord.distinct('employee', { organizationId: req.org, date: today }),
  ]);
  const onLeave = leaves.length ? await Employee.countDocuments({ ...base, _id: { $in: leaves }, employmentStatus: { $nin: FORMER } }) : 0;
  res.json({ total, active, onLeave, exited });
});

// Slim list for dropdowns (managers, HR managers) -- no personal data
router.get('/options', allow('super_admin', 'hr_admin'), async (req, res) => {
  const items = await Employee.find({ organizationId: req.org, employmentStatus: { $nin: FORMER } }).sort({ employeeId: 1 }).select('employeeId firstName lastName').lean();
  res.json(items.map((e) => ({ id: e._id, label: `${e.employeeId} - ${e.firstName} ${e.lastName}` })));
});

router.get('/me', async (req, res) => {
  if (!req.user.employeeId) throw new HttpError(404, 'No employee profile is linked to this account');
  const e = await find(req, String(req.user.employeeId));
  res.json(view(e, req, await lookups(req.org), await peopleNames(req.org, [e]), true));
});

router.post('/', allow(...ADMIN), async (req, res) => {
  const { data, sensitive } = await parse(req, req.body, { partial: false });
  if (await Employee.exists({ organizationId: req.org, officialEmail: data.officialEmail })) throw bad({ officialEmail: 'Already in use' });
  await checkUnique(req, sensitive);
  const emp = await createEmployee(req.org, data, sensitive);
  await audit(req, 'Employee Created', { employee: emp });
  await Notification.create({ organizationId: req.org, audience: 'admins', title: 'New employee added', message: `${emp.firstName} ${emp.lastName} (${emp.employeeId}) was added.` });
  res.status(201).json(view(emp, req, await lookups(req.org), await peopleNames(req.org, [emp]), true));
});

router.get('/:id/hierarchy', async (req, res) => {
  const e = await find(req, req.params.id);
  res.json(await chainFor(req.org, e));
});

router.get('/:id', async (req, res) => {
  const e = await find(req, req.params.id);
  res.json(view(e, req, await lookups(req.org), await peopleNames(req.org, [e]), true));
});

// ---------- change tracking ----------
const TRACKED = { departmentId: 'Department Changed', designationId: 'Designation Changed', reportingManagerId: 'Manager Changed', employmentStatus: 'Employee Status Changed', locationId: 'Location Changed', businessUnitId: 'Business Unit Changed', employeeTypeId: 'Employee Type Changed', jobLevelId: 'Job Level Changed' };
// Audits each tracked change as "From -> To" using master-data labels (department names, employee IDs, status words) -- never personal values.
const auditChanges = async (req, e, prev) => {
  const names = await lookups(req.org);
  const people = await peopleNames(req.org, [{ reportingManagerId: prev.reportingManagerId }, e]);
  const show = (k, v) => (!v ? 'none' : k === 'employmentStatus' ? v : k === 'reportingManagerId' ? people.get(String(v))?.code || 'unknown' : names.get(String(v)) || 'unknown');
  for (const [k, action] of Object.entries(TRACKED)) {
    if (String(prev[k] ?? '') !== String(e[k] ?? '')) await audit(req, action, { employee: e, detail: `${show(k, prev[k])} -> ${show(k, e[k])}` });
  }
};
const guardSelfLeaving = (req, e, status) => {
  if (FORMER.includes(status) && String(e._id) === String(req.user.employeeId)) throw new HttpError(409, 'You cannot end your own employment record');
};

router.put('/:id', async (req, res) => {
  const e = await find(req, req.params.id);
  const admin = ADMIN.includes(req.role);
  if (!admin && !isSelf(req, e)) throw new HttpError(403, 'You do not have permission to do this');
  const { data, sensitive } = await parse(req, req.body, { partial: true, fields: admin ? undefined : SELF_EDITABLE, current: e });
  if (data.officialEmail && data.officialEmail !== e.officialEmail && (await Employee.exists({ organizationId: req.org, officialEmail: data.officialEmail, _id: { $ne: e._id } }))) throw bad({ officialEmail: 'Already in use' });
  await checkUnique(req, sensitive, e._id);
  if (data.employmentStatus) guardSelfLeaving(req, e, data.employmentStatus);
  const prev = Object.fromEntries(Object.keys(TRACKED).map((k) => [k, e[k]]));
  const same = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '') || String(a ?? '') === String(b ?? '');
  const changed = Object.keys(data).filter((k) => !same(typeof e[k]?.toObject === 'function' ? e[k].toObject() : e[k], data[k]));
  Object.assign(e, data);
  applySensitive(e, sensitive);
  changed.push(...Object.keys(sensitive));
  await e.save().catch((x) => { throw dupSensitive(x) || x; });
  const other = changed.filter((k) => !TRACKED[k]);
  if (other.length) await audit(req, 'Employee Updated', { employee: e, detail: `Fields: ${other.join(', ')}` });
  await auditChanges(req, e, prev);
  if (FORMER.includes(e.employmentStatus) && !FORMER.includes(prev.employmentStatus)) await onLeaving(e);
  res.json(view(e, req, await lookups(req.org), await peopleNames(req.org, [e]), true));
});

router.post('/:id/status', allow(...ADMIN), async (req, res) => {
  const e = await find(req, req.params.id);
  const status = req.body.status;
  if (!STATUSES.includes(status)) throw bad({ status: 'Invalid' });
  guardSelfLeaving(req, e, status);
  const prev = Object.fromEntries(Object.keys(TRACKED).map((k) => [k, e[k]]));
  if (status !== e.employmentStatus) {
    e.employmentStatus = status;
    await e.save();
    await auditChanges(req, e, prev);
    if (FORMER.includes(status)) await onLeaving(e);
  }
  res.json(view(e, req, await lookups(req.org), await peopleNames(req.org, [e]), true));
});

// ---------- timeline ----------
const TIMELINE = { 'Employee Created': 'Employee Created', 'Employee Updated': 'Profile Updated', 'Department Changed': 'Department Changed', 'Designation Changed': 'Designation Changed', 'Manager Changed': 'Manager Changed', 'Employee Status Changed': 'Status Changed', 'Location Changed': 'Location Changed', 'Business Unit Changed': 'Business Unit Changed', 'Employee Type Changed': 'Employee Type Changed', 'Job Level Changed': 'Job Level Changed',
  'Document Added': 'Document Added', 'Document Updated': 'Document Updated', 'Document Replaced': 'Document Replaced', 'Document Deleted': 'Document Deleted',
  'Previous Employment Added': 'Previous Employment Added', 'Previous Employment Updated': 'Previous Employment Updated', 'Previous Employment Deleted': 'Previous Employment Deleted' };
router.get('/:id/timeline', async (req, res) => {
  const e = await find(req, req.params.id);
  if (!ADMIN.includes(req.role) && !isSelf(req, e)) throw new HttpError(403, 'You do not have permission to view this');
  const filter = { organizationId: req.org, employeeId: e._id, action: { $in: Object.keys(TIMELINE) } };
  const { limit, page, skip } = paging(req.query, 50);
  const [items, total] = await Promise.all([AuditLog.find(filter).sort({ at: -1 }).skip(skip).limit(limit).lean(), AuditLog.countDocuments(filter)]);
  res.json({ items: items.map((a) => ({ id: a._id, action: TIMELINE[a.action], detail: a.detail, user: a.userName, at: a.at })), total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});

// Decryption happens only here, only for allowed viewers, and the value is never logged.
router.post('/:id/reveal', limiters.reveal, async (req, res) => {
  const e = await find(req, req.params.id);
  const field = req.body.field;
  if (!['aadhaar', 'pan'].includes(field)) throw bad({ field: 'Must be aadhaar or pan' });
  if (!canSeeSensitive(req, e)) throw new HttpError(403, 'You do not have permission to view this');
  const enc = field === 'aadhaar' ? e.aadhaarEnc : e.panEnc;
  if (!enc) throw new HttpError(404, 'Not on file');
  await audit(req, 'Aadhaar/PAN Viewed', { employee: e, detail: `Field: ${field === 'pan' ? 'PAN' : 'Aadhaar'}` });
  const plain = decrypt(enc);
  res.json({ value: field === 'aadhaar' ? plain.replace(/(\d{4})(\d{4})(\d{4})/, '$1 $2 $3') : plain });
});

// ---------- previous employment ----------
const PREV_TEXT = ['employer', 'designation', 'employmentType', 'reasonForLeaving', 'location', 'previousEmployeeId', 'contactPerson', 'contactPhone', 'notes'];
const parsePrev = (b) => {
  const errors = {}, d = {};
  for (const k of PREV_TEXT) d[k] = String(b[k] ?? '').trim();
  if (!d.employer) errors.employer = 'Required';
  for (const k of ['dateOfJoining', 'dateOfLeaving']) { if (b[k]) { if (isNaN(new Date(b[k]))) errors[k] = 'Invalid date'; else d[k] = new Date(b[k]); } else d[k] = null; }
  if (d.dateOfJoining && d.dateOfLeaving && d.dateOfLeaving < d.dateOfJoining) errors.dateOfLeaving = 'Must be after joining date';
  if (b.lastDrawnSalary === '' || b.lastDrawnSalary == null) d.lastDrawnSalary = null;
  else if (!(Number(b.lastDrawnSalary) >= 0)) errors.lastDrawnSalary = 'Must be a positive number'; else d.lastDrawnSalary = Number(b.lastDrawnSalary);
  const email = String(b.contactEmail ?? '').trim().toLowerCase();
  if (email && !EMAIL.test(email)) errors.contactEmail = 'Invalid email'; else d.contactEmail = email;
  if (Object.keys(errors).length) throw bad(errors);
  return d;
};
const prevAccess = async (req) => {
  const e = await find(req, req.params.id);
  if (!canSeePrevious(req, e)) throw new HttpError(403, 'You do not have permission to view this');
  return e;
};

router.get('/:id/previous-employment', async (req, res) => {
  const e = await prevAccess(req);
  const rows = await PreviousEmployment.find({ organizationId: req.org, employee: e._id }).lean();
  const key = (r) => [r.dateOfLeaving ? +r.dateOfLeaving : Infinity, r.dateOfJoining ? +r.dateOfJoining : 0]; // latest employment first; no leaving date = ongoing
  res.json(rows.sort((a, b) => { const [x, y] = [key(a), key(b)]; return (y[0] - x[0]) || (y[1] - x[1]) || 0; }));
});
router.post('/:id/previous-employment', async (req, res) => {
  const e = await prevAccess(req);
  const rec = await PreviousEmployment.create({ ...parsePrev(req.body), organizationId: req.org, employee: e._id, employeeCode: e.employeeId });
  await audit(req, 'Previous Employment Added', { employee: e });
  res.status(201).json(rec);
});
router.put('/:id/previous-employment/:pid', async (req, res) => {
  const e = await prevAccess(req);
  if (!isId(req.params.pid)) throw new HttpError(404, 'Record not found');
  const rec = await PreviousEmployment.findOneAndUpdate({ _id: req.params.pid, organizationId: req.org, employee: e._id }, parsePrev(req.body), { returnDocument: 'after' });
  if (!rec) throw new HttpError(404, 'Record not found');
  await audit(req, 'Previous Employment Updated', { employee: e });
  res.json(rec);
});
router.delete('/:id/previous-employment/:pid', async (req, res) => {
  const e = await prevAccess(req);
  const rec = isId(req.params.pid) && (await PreviousEmployment.findOneAndDelete({ _id: req.params.pid, organizationId: req.org, employee: e._id }));
  if (!rec) throw new HttpError(404, 'Record not found');
  await audit(req, 'Previous Employment Deleted', { employee: e });
  res.json({ ok: true });
});

module.exports = router;
module.exports.nextEmployeeId = nextEmployeeId;
module.exports.createEmployee = createEmployee;
module.exports.shared = { ADMIN, find, isSelf, listFilter, lookups, peopleNames, parse, applySensitive, checkUnique, nextEmployeeId, STATUSES, EMAIL, PHONE, canSeeSensitive };
