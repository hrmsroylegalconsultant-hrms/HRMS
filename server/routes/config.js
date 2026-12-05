// Phase 2 configuration: org structure, hierarchy, holiday calendars, attendance/leave config, approval workflows.
const router = require('express').Router();
const { Employee, Master, HolidayCalendar, AttendanceCode, AttendanceConfig, LeaveType, ApprovalWorkflow, Organization, FORMER } = require('../models');
const { limiters } = require('../ratelimit');
const { HttpError, bad, auth, can, audit, isId, esc } = require('../lib');
const { requireModule } = require('../entitlements');
const { attendanceDefaults } = require('../defaults');

router.use(auth);
router.use((req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)));
router.use('/attendance', requireModule('attendance'));
router.use('/leave-types', requireModule('leave'));

const CODE = /^[A-Z0-9_-]{1,12}$/;
const CODE_MSG = 'Required: 1-12 letters, digits, - or _';
const str = (v) => String(v ?? '').trim();
const flag = (v, dflt) => (typeof v === 'boolean' ? v : dflt);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const dupMsg = (e, fields) => {
  if (e.code !== 11000) return null;
  const k = Object.keys(e.keyPattern || {}).find((f) => fields[f]);
  return bad({ [k || Object.keys(fields)[0]]: fields[k] || Object.values(fields)[0] });
};
// Audit detail is built from codes and field names only, never free text.
const detail = (code, changed) => [code && `Code: ${code}`, changed?.length && `Fields: ${changed.join(', ')}`].filter(Boolean).join('; ') || undefined;

// ======================================================================
// Org-structure lists: departments, sub-departments, designations, job levels, locations, business units, employee types
// ======================================================================
const KIND = {
  department: { label: 'Department', perm: 'departments', field: 'departmentId', code: true, refs: { headId: 'employee' } },
  subDepartment: { label: 'Sub-department', perm: 'departments', field: 'subDepartmentId', code: true, refs: { parentId: 'department!' } },
  designation: { label: 'Designation', perm: 'designations', field: 'designationId', code: true, refs: { departmentId: 'department', jobLevelId: 'jobLevel' } },
  jobLevel: { label: 'Job Level', perm: 'jobLevels', field: 'jobLevelId', code: true, text: ['description'] },
  businessUnit: { label: 'Business Unit', perm: 'businessUnits', field: 'businessUnitId', code: true, refs: { headId: 'employee' } },
  location: { label: 'Location', perm: 'locations', field: 'locationId', code: true, text: ['address', 'city', 'state', 'country', 'pincode'] },
  employeeType: { label: 'Employee Type', perm: 'employeeTypes', field: 'employeeTypeId', text: ['description'] },
};
const kindOf = (req, _res, next) => {
  req.spec = KIND[req.params.kind];
  if (!req.spec) throw new HttpError(404, 'Unknown list');
  next();
};
const guard = (req, res, next) => can(req.spec.perm)(req, res, next);

router.get('/masters/:kind', kindOf, async (req, res) => {
  const { spec } = req;
  const { q, status, parentId, departmentId, jobLevelId } = req.query;
  const filter = { organizationId: req.org, kind: req.params.kind };
  if (status === 'active' || status === 'inactive') filter.active = status === 'active';
  for (const [k, v] of Object.entries({ parentId, departmentId, jobLevelId })) if (v) { if (!isId(v)) throw bad({ [k]: 'Invalid' }); filter[k] = v; }
  if (q) { const r = { $regex: esc(str(q).slice(0, 100)), $options: 'i' }; filter.$or = [{ name: r }, { code: r }]; }
  const [items, counts, names] = await Promise.all([
    Master.find(filter).sort({ name: 1 }).lean(),
    Employee.aggregate([{ $match: { organizationId: req.org, employmentStatus: { $nin: FORMER } } }, { $group: { _id: '$' + spec.field, n: { $sum: 1 } } }]),
    Master.find({ organizationId: req.org }).select('name').lean(),
  ]);
  const heads = await Employee.find({ organizationId: req.org, _id: { $in: items.map((m) => m.headId).filter(Boolean) } }).select('firstName lastName employeeId').lean();
  const n = new Map(counts.map((c) => [String(c._id), c.n]));
  const nm = new Map(names.map((m) => [String(m._id), m.name]));
  const hd = new Map(heads.map((h) => [String(h._id), `${h.employeeId} - ${h.firstName} ${h.lastName}`]));
  res.json(items.map((m) => ({
    id: m._id, name: m.name, code: m.code, description: m.description, active: m.active, employeeCount: n.get(String(m._id)) || 0,
    headId: m.headId, head: hd.get(String(m.headId)), parentId: m.parentId, parent: nm.get(String(m.parentId)),
    departmentId: m.departmentId, department: nm.get(String(m.departmentId)), jobLevelId: m.jobLevelId, jobLevel: nm.get(String(m.jobLevelId)),
    address: m.address, city: m.city, state: m.state, country: m.country, pincode: m.pincode,
  })));
});

const saveMaster = async (req, existing) => {
  const { spec } = req, b = req.body, errors = {}, d = {};
  d.name = str(b.name);
  if (!d.name || d.name.length > 80) errors.name = 'Required (max 80 characters)';
  if (spec.code) { d.code = str(b.code).toUpperCase(); if (!CODE.test(d.code)) errors.code = CODE_MSG; }
  for (const k of spec.text || []) { d[k] = str(b[k]).slice(0, k === 'address' || k === 'description' ? 300 : 80) || undefined; }
  if (req.params.kind === 'location') {
    d.country = d.country || 'India';
    if (d.pincode && d.country === 'India' && !/^\d{6}$/.test(d.pincode)) errors.pincode = 'Indian pincodes have 6 digits';
  }
  for (const [k, ref] of Object.entries(spec.refs || {})) {
    const need = ref.endsWith('!'), kind = ref.replace('!', ''), v = b[k];
    if (!v) { if (need) errors[k] = 'Required'; d[k] = undefined; continue; }
    // a newly chosen reference must be active; keeping the current one is always fine
    const keep = existing && String(existing[k]) === String(v);
    const ok = isId(v) && (kind === 'employee'
      ? await Employee.exists({ _id: v, organizationId: req.org, ...(!keep && { employmentStatus: { $nin: FORMER } }) })
      : await Master.exists({ _id: v, organizationId: req.org, kind, ...(!keep && { active: true }) }));
    if (ok) d[k] = v; else errors[k] = 'Invalid selection';
  }
  if (Object.keys(errors).length) throw bad(errors);
  const m = existing || new Master({ organizationId: req.org, kind: req.params.kind });
  const before = existing && existing.toObject();
  const wasActive = m.active;
  if (typeof b.active === 'boolean') m.active = b.active;
  const changed = existing ? Object.keys(d).filter((k) => String(before[k] ?? '') !== String(d[k] ?? '')) : [];
  Object.assign(m, d);
  try { await m.save(); } catch (e) { throw dupMsg(e, { code: 'Already exists', name: 'Already exists' }) || e; }
  if (!existing) await audit(req, `${spec.label} Created`, { detail: detail(m.code) });
  else {
    if (changed.length) await audit(req, `${spec.label} Updated`, { detail: detail(m.code, changed) });
    if (wasActive !== m.active) await audit(req, `${spec.label} ${m.active ? 'Activated' : 'Deactivated'}`, { detail: detail(m.code) });
  }
  return { id: m._id, name: m.name, code: m.code, active: m.active };
};
const loadMaster = async (req) => {
  const m = isId(req.params.id) && (await Master.findOne({ _id: req.params.id, organizationId: req.org, kind: req.params.kind }));
  if (!m) throw new HttpError(404, 'Not found');
  return m;
};
router.post('/masters/:kind', kindOf, guard, async (req, res) => res.status(201).json(await saveMaster(req)));
router.put('/masters/:kind/:id', kindOf, guard, async (req, res) => res.json(await saveMaster(req, await loadMaster(req))));

// Records in use are never deleted; deactivate them instead.
router.delete('/masters/:kind/:id', kindOf, guard, async (req, res) => {
  const m = await loadMaster(req), { spec } = req, org = req.org, id = m._id;
  const [employees, children] = await Promise.all([
    Employee.countDocuments({ organizationId: org, [spec.field]: id }),
    ({
      department: () => Master.countDocuments({ organizationId: org, $or: [{ kind: 'subDepartment', parentId: id }, { kind: 'designation', departmentId: id }] }),
      jobLevel: () => Master.countDocuments({ organizationId: org, kind: 'designation', jobLevelId: id }),
      location: () => HolidayCalendar.countDocuments({ organizationId: org, $or: [{ locationId: id }, { 'holidays.locationId': id }] }),
    }[req.params.kind] || (async () => 0))(),
  ]);
  if (employees) throw new HttpError(409, `This ${spec.label.toLowerCase()} is assigned to ${employees} employee${employees === 1 ? '' : 's'} and cannot be deleted. Deactivate it instead.`);
  if (children) throw new HttpError(409, `This ${spec.label.toLowerCase()} is used by other configuration and cannot be deleted. Deactivate it instead.`);
  await m.deleteOne();
  await audit(req, `${spec.label} Deleted`, { detail: detail(m.code) });
  res.json({ ok: true });
});

// ---------- reporting hierarchy ----------
// Employee -> Reporting Manager -> Department Head -> Business Unit Head
const chainFor = async (org, emp) => {
  const [dept, bu] = await Promise.all([emp.departmentId && Master.findById(emp.departmentId).lean(), emp.businessUnitId && Master.findById(emp.businessUnitId).lean()]);
  const ids = [emp.reportingManagerId, dept?.headId, bu?.headId];
  const people = await Employee.find({ organizationId: org, _id: { $in: ids.filter(Boolean) } }).select('employeeId firstName lastName').lean();
  const p = new Map(people.map((x) => [String(x._id), { id: x._id, code: x.employeeId, name: `${x.firstName} ${x.lastName}` }]));
  return [
    { label: 'Employee', id: emp._id, code: emp.employeeId, name: `${emp.firstName} ${emp.lastName}` },
    ...['Reporting Manager', 'Department Head', 'Business Unit Head'].map((label, i) => ({ label, ...(ids[i] && p.get(String(ids[i]))) })),
  ];
};
router.get('/hierarchy', can('orgStructure'), async (req, res) => {
  const [emps, masters] = await Promise.all([
    Employee.find({ organizationId: req.org, employmentStatus: { $nin: FORMER } }).sort({ employeeId: 1 })
      .select('employeeId firstName lastName reportingManagerId hrManagerId departmentId designationId businessUnitId').lean(),
    Master.find({ organizationId: req.org }).select('name headId').lean(),
  ]);
  const m = new Map(masters.map((x) => [String(x._id), x]));
  const e = new Map(emps.map((x) => [String(x._id), x]));
  const nm = (id) => { const x = e.get(String(id)); return x ? `${x.firstName} ${x.lastName}` : undefined; };
  res.json(emps.map((x) => ({
    id: x._id, code: x.employeeId, name: `${x.firstName} ${x.lastName}`, designation: m.get(String(x.designationId))?.name, department: m.get(String(x.departmentId))?.name,
    managerId: e.has(String(x.reportingManagerId)) ? x.reportingManagerId : undefined, manager: nm(x.reportingManagerId), hrManager: nm(x.hrManagerId),
    departmentHead: nm(m.get(String(x.departmentId))?.headId), businessUnitHead: nm(m.get(String(x.businessUnitId))?.headId),
  })));
});

// ======================================================================
// Holiday calendars
// ======================================================================
const HOLIDAY_TYPES = ['national', 'regional', 'company', 'optional'];
const day = (v) => (/^\d{4}-\d{2}-\d{2}/.test(v) && !isNaN(new Date(v.slice(0, 10))) ? new Date(v.slice(0, 10)) : null);
const locCheck = async (req, v) => (!v ? undefined : isId(v) && (await Master.exists({ _id: v, organizationId: req.org, kind: 'location' })) ? v : null);

const calView = (c, names, full) => ({
  id: c._id, name: c.name, year: c.year, locationId: c.locationId, location: names.get(String(c.locationId)), active: c.active, holidayCount: c.holidays.length,
  ...(full && { holidays: [...c.holidays].sort((a, b) => a.date - b.date).map((h) => ({ id: h._id, name: h.name, date: h.date, type: h.type, locationId: h.locationId, location: names.get(String(h.locationId)), description: h.description, active: h.active })) }),
});
const locNames = async (org) => new Map((await Master.find({ organizationId: org, kind: 'location' }).select('name').lean()).map((m) => [String(m._id), m.name]));
const loadCal = async (req) => {
  const c = isId(req.params.id) && (await HolidayCalendar.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!c) throw new HttpError(404, 'Calendar not found');
  return c;
};

router.get('/holiday-calendars', async (req, res) => {
  const { q, status, locationId } = req.query;
  const filter = { organizationId: req.org };
  if (status === 'active' || status === 'inactive') filter.active = status === 'active';
  if (locationId) { if (!isId(locationId)) throw bad({ locationId: 'Invalid' }); filter.locationId = locationId; }
  if (q) filter.name = { $regex: esc(str(q).slice(0, 100)), $options: 'i' };
  const [items, names, org] = await Promise.all([HolidayCalendar.find(filter).sort({ year: -1, name: 1 }).lean(), locNames(req.org), Organization.findById(req.org).select('defaultHolidayCalendarId').lean()]);
  res.json(items.map((c) => ({ ...calView(c, names), isDefault: String(org.defaultHolidayCalendarId) === String(c._id) })));
});
router.get('/holiday-calendars/:id', async (req, res) => res.json(calView(await loadCal(req), await locNames(req.org), true)));

const saveCal = async (req, existing) => {
  const b = req.body, errors = {};
  const name = str(b.name);
  if (!name || name.length > 80) errors.name = 'Required (max 80 characters)';
  let year;
  if (b.year !== undefined && b.year !== '' && b.year !== null) { year = Number(b.year); if (!Number.isInteger(year) || year < 2000 || year > 2100) errors.year = 'Enter a year between 2000 and 2100'; }
  const loc = await locCheck(req, b.locationId);
  if (loc === null) errors.locationId = 'Invalid selection';
  if (Object.keys(errors).length) throw bad(errors);
  const c = existing || new HolidayCalendar({ organizationId: req.org });
  const wasActive = c.active, before = existing && existing.toObject();
  const next = { name, year, locationId: loc };
  const changed = existing ? Object.keys(next).filter((k) => String(before[k] ?? '') !== String(next[k] ?? '')) : [];
  if (typeof b.active === 'boolean' && b.active !== c.active) {
    if (!b.active && String((await Organization.findById(req.org).select('defaultHolidayCalendarId').lean()).defaultHolidayCalendarId) === String(c._id)) throw new HttpError(409, 'This is the default holiday calendar. Choose another default in Organization Settings first.');
    c.active = b.active;
  }
  Object.assign(c, next);
  try { await c.save(); } catch (e) { throw dupMsg(e, { name: 'A calendar with this name already exists' }) || e; }
  if (!existing) await audit(req, 'Holiday Calendar Created', { detail: year ? `Year: ${year}` : undefined });
  else {
    if (changed.length) await audit(req, 'Holiday Calendar Updated', { detail: detail(null, changed) });
    if (wasActive !== c.active) await audit(req, `Holiday Calendar ${c.active ? 'Activated' : 'Deactivated'}`);
  }
  return calView(c, await locNames(req.org), true);
};
router.post('/holiday-calendars', can('holidayCalendar'), async (req, res) => res.status(201).json(await saveCal(req)));
router.put('/holiday-calendars/:id', can('holidayCalendar'), async (req, res) => res.json(await saveCal(req, await loadCal(req))));

const parseHoliday = async (req, cal, holiday) => {
  const b = req.body, errors = {};
  const name = str(b.name), date = day(str(b.date));
  if (!name || name.length > 100) errors.name = 'Required (max 100 characters)';
  if (!date) errors.date = 'Enter a valid date';
  else if (cal.year && date.getUTCFullYear() !== cal.year) errors.date = `Must fall in ${cal.year}`;
  if (!HOLIDAY_TYPES.includes(b.type)) errors.type = 'Select a holiday type';
  const loc = await locCheck(req, b.locationId);
  if (loc === null) errors.locationId = 'Invalid selection';
  if (date && cal.holidays.some((h) => h.date.getTime() === date.getTime() && h.name.toLowerCase() === name.toLowerCase() && String(h._id) !== String(holiday?._id))) errors.name = 'This holiday is already on that date';
  if (Object.keys(errors).length) throw bad(errors);
  return { name, date, type: b.type, locationId: loc, description: str(b.description).slice(0, 300) || undefined, active: flag(b.active, holiday?.active ?? true) };
};
const dateStr = (d) => d.toISOString().slice(0, 10);
router.post('/holiday-calendars/:id/holidays', can('holidayCalendar'), async (req, res) => {
  const cal = await loadCal(req);
  const h = await parseHoliday(req, cal);
  cal.holidays.push(h);
  await cal.save();
  await audit(req, 'Holiday Created', { detail: `Date: ${dateStr(h.date)}; Type: ${h.type}` });
  res.status(201).json(calView(cal, await locNames(req.org), true));
});
const loadHoliday = async (req) => {
  const cal = await loadCal(req);
  const h = isId(req.params.hid) && cal.holidays.id(req.params.hid);
  if (!h) throw new HttpError(404, 'Holiday not found');
  return { cal, h };
};
router.put('/holiday-calendars/:id/holidays/:hid', can('holidayCalendar'), async (req, res) => {
  const { cal, h } = await loadHoliday(req);
  const next = await parseHoliday(req, cal, h);
  const changed = Object.keys(next).filter((k) => String(h[k] ?? '') !== String(next[k] ?? ''));
  h.set(next);
  await cal.save();
  if (changed.length) await audit(req, 'Holiday Updated', { detail: `Date: ${dateStr(h.date)}; Fields: ${changed.join(', ')}` });
  res.json(calView(cal, await locNames(req.org), true));
});
router.delete('/holiday-calendars/:id/holidays/:hid', can('holidayCalendar'), async (req, res) => {
  const { cal, h } = await loadHoliday(req);
  const when = dateStr(h.date);
  h.deleteOne();
  await cal.save();
  await audit(req, 'Holiday Deleted', { detail: `Date: ${when}` });
  res.json(calView(cal, await locNames(req.org), true));
});

// ======================================================================
// Attendance configuration (rules only; the calculation engine comes later)
// ======================================================================
const CATEGORIES = ['present', 'absent', 'half_day', 'leave', 'weekly_off', 'holiday'];
const ACTIONS = ['none', 'half_day', 'loss_of_pay', 'deduct_leave'];
const codeView = (c) => ({ id: c._id, code: c.code, name: c.name, category: c.category, description: c.description, active: c.active });

router.get('/attendance/codes', can('attendanceConfig'), async (req, res) => {
  const { q, status, category } = req.query;
  const filter = { organizationId: req.org };
  if (status === 'active' || status === 'inactive') filter.active = status === 'active';
  if (CATEGORIES.includes(category)) filter.category = category;
  if (q) { const r = { $regex: esc(str(q).slice(0, 100)), $options: 'i' }; filter.$or = [{ name: r }, { code: r }]; }
  res.json((await AttendanceCode.find(filter).sort({ code: 1 }).lean()).map(codeView));
});
const saveCode = async (req, existing) => {
  const b = req.body, errors = {};
  const code = str(b.code).toUpperCase(), name = str(b.name);
  if (!CODE.test(code)) errors.code = CODE_MSG;
  if (!name || name.length > 60) errors.name = 'Required (max 60 characters)';
  if (!CATEGORIES.includes(b.category)) errors.category = 'Select a category';
  if (Object.keys(errors).length) throw bad(errors);
  const c = existing || new AttendanceCode({ organizationId: req.org });
  const next = { code, name, category: b.category, description: str(b.description).slice(0, 200) || undefined };
  const before = existing && existing.toObject(), wasActive = c.active;
  const changed = existing ? Object.keys(next).filter((k) => String(before[k] ?? '') !== String(next[k] ?? '')) : [];
  if (typeof b.active === 'boolean') c.active = b.active;
  Object.assign(c, next);
  try { await c.save(); } catch (e) { throw dupMsg(e, { code: 'Already exists' }) || e; }
  if (!existing) await audit(req, 'Attendance Code Created', { detail: detail(c.code) });
  else if (changed.length || wasActive !== c.active) await audit(req, 'Attendance Code Updated', { detail: detail(c.code, [...changed, ...(wasActive !== c.active ? ['active'] : [])]) });
  return codeView(c);
};
const loadCode = async (req) => {
  const c = isId(req.params.id) && (await AttendanceCode.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!c) throw new HttpError(404, 'Not found');
  return c;
};
router.post('/attendance/codes', can('attendanceConfig'), async (req, res) => res.status(201).json(await saveCode(req)));
router.put('/attendance/codes/:id', can('attendanceConfig'), async (req, res) => res.json(await saveCode(req, await loadCode(req))));

const RULE_KEYS = ['workingDays', 'weeklyOff', 'shiftStart', 'shiftEnd', 'gracePeriodMinutes', 'lateComing', 'earlyLeaving', 'minimumWorkingHours', 'halfDayHours', 'fullDayHours'];
const currentRules = async (org) => {
  const c = await AttendanceConfig.findOne({ organizationId: org._id }).lean();
  const d = attendanceDefaults(org.defaultWorkingDays);
  return Object.fromEntries(RULE_KEYS.map((k) => [k, c?.[k] ?? d[k]]));
};
router.get('/attendance/config', can('attendanceConfig'), async (req, res) => res.json(await currentRules(await Organization.findById(req.org))));

const days = (v) => Array.isArray(v) && v.every((n) => Number.isInteger(n) && n >= 0 && n <= 6) && new Set(v).size === v.length;
const num = (v, min, max, int) => { const n = typeof v === 'number' ? v : v === '' || v == null ? NaN : Number(v); return Number.isFinite(n) && n >= min && n <= max && (!int || Number.isInteger(n)) ? n : null; };
router.put('/attendance/config', can('attendanceConfig'), async (req, res) => {
  const org = await Organization.findById(req.org);
  const cur = await currentRules(org), b = req.body, errors = {}, next = { ...cur };
  for (const k of ['workingDays', 'weeklyOff']) if (b[k] !== undefined) { if (days(b[k])) next[k] = [...b[k]].sort(); else errors[k] = 'Choose days of the week'; }
  if (!errors.workingDays && !next.workingDays.length) errors.workingDays = 'Choose at least one working day';
  if (!errors.weeklyOff && !errors.workingDays && next.workingDays.some((d) => next.weeklyOff.includes(d))) errors.weeklyOff = 'A day cannot be both a working day and a weekly off';
  for (const k of ['shiftStart', 'shiftEnd']) if (b[k] !== undefined) { if (/^([01]\d|2[0-3]):[0-5]\d$/.test(b[k])) next[k] = b[k]; else errors[k] = 'Use HH:MM (24-hour)'; }
  const numeric = { gracePeriodMinutes: [0, 180, true], minimumWorkingHours: [0, 24], halfDayHours: [0, 24], fullDayHours: [0, 24] };
  for (const [k, [min, max, int]] of Object.entries(numeric)) if (b[k] !== undefined) { const n = num(b[k], min, max, int); if (n === null) errors[k] = `Enter a number between ${min} and ${max}`; else next[k] = n; }
  for (const k of ['lateComing', 'earlyLeaving']) if (b[k] !== undefined) {
    const n = num(b[k]?.allowedPerMonth, 0, 31, true);
    if (n === null || !ACTIONS.includes(b[k]?.action)) errors[k] = 'Enter allowed occurrences per month (0-31) and an action'; else next[k] = { allowedPerMonth: n, action: b[k].action };
  }
  if (!errors.halfDayHours && !errors.fullDayHours && next.halfDayHours > next.fullDayHours) errors.halfDayHours = 'Cannot exceed full day hours';
  if (!errors.minimumWorkingHours && !errors.fullDayHours && next.minimumWorkingHours > next.fullDayHours) errors.minimumWorkingHours = 'Cannot exceed full day hours';
  if (Object.keys(errors).length) throw bad(errors);
  const changed = RULE_KEYS.filter((k) => !same(cur[k], next[k]));
  if (changed.length) {
    await AttendanceConfig.updateOne({ organizationId: req.org }, { $set: next }, { upsert: true });
    await audit(req, 'Attendance Rule Changed', { detail: detail(null, changed) });
  }
  res.json(next);
});

// ======================================================================
// Leave types (configuration only)
// ======================================================================
const ACCRUAL = ['none', 'monthly', 'quarterly', 'half_yearly', 'yearly'];
const leaveView = (l) => ({
  id: l._id, name: l.name, code: l.code, paid: l.paid, annualEntitlement: l.annualEntitlement, accrualFrequency: l.accrualFrequency,
  carryForward: l.carryForward, maxCarryForward: l.maxCarryForward, encashmentAllowed: l.encashmentAllowed, requiresApproval: l.requiresApproval, active: l.active,
  minDays: l.minDays ?? 0.5, maxDays: l.maxDays ?? 0, allowHalfDay: l.allowHalfDay !== false, requiresAttachment: !!l.requiresAttachment, attachmentAfterDays: l.attachmentAfterDays ?? 0,
});
router.get('/leave-types', can('leaveConfig'), async (req, res) => {
  const { q, status, paid } = req.query;
  const filter = { organizationId: req.org };
  if (status === 'active' || status === 'inactive') filter.active = status === 'active';
  if (paid === 'paid' || paid === 'unpaid') filter.paid = paid === 'paid';
  if (q) { const r = { $regex: esc(str(q).slice(0, 100)), $options: 'i' }; filter.$or = [{ name: r }, { code: r }]; }
  res.json((await LeaveType.find(filter).sort({ name: 1 }).lean()).map(leaveView));
});
const saveLeave = async (req, existing) => {
  const b = req.body, errors = {};
  const name = str(b.name), code = str(b.code).toUpperCase();
  if (!name || name.length > 60) errors.name = 'Required (max 60 characters)';
  if (!CODE.test(code)) errors.code = CODE_MSG;
  if (typeof b.paid !== 'boolean') errors.paid = 'Choose paid or unpaid';
  const annualEntitlement = num(b.annualEntitlement, 0, 366);
  if (annualEntitlement === null) errors.annualEntitlement = 'Enter 0 to 366 days';
  if (!ACCRUAL.includes(b.accrualFrequency)) errors.accrualFrequency = 'Select a frequency';
  const carryForward = flag(b.carryForward, false);
  const maxCarryForward = carryForward ? num(b.maxCarryForward, 0, 366) : 0;
  if (maxCarryForward === null) errors.maxCarryForward = 'Enter 0 to 366 days';
  if (b.paid === false && annualEntitlement > 0) errors.annualEntitlement = 'Unpaid leave has no entitlement';
  const minDays = b.minDays === undefined ? 0.5 : num(b.minDays, 0.5, 366), maxDays = b.maxDays === undefined || b.maxDays === '' ? 0 : num(b.maxDays, 0, 366);
  if (minDays === null || Math.round(minDays * 2) !== minDays * 2) errors.minDays = 'Enter 0.5 to 366 days (in half days)';
  if (maxDays === null) errors.maxDays = 'Enter 0 (no limit) to 366 days';
  else if (!errors.minDays && maxDays > 0 && maxDays < minDays) errors.maxDays = 'Cannot be less than the minimum days';
  const requiresAttachment = flag(b.requiresAttachment, false), attachmentAfterDays = requiresAttachment && b.attachmentAfterDays !== undefined && b.attachmentAfterDays !== '' ? num(b.attachmentAfterDays, 0, 366) : 0;
  if (attachmentAfterDays === null) errors.attachmentAfterDays = 'Enter 0 to 366 days';
  if (Object.keys(errors).length) throw bad(errors);
  const l = existing || new LeaveType({ organizationId: req.org });
  const next = { name, code, paid: b.paid, annualEntitlement, accrualFrequency: b.accrualFrequency, carryForward, maxCarryForward, encashmentAllowed: flag(b.encashmentAllowed, false), requiresApproval: flag(b.requiresApproval, true), minDays, maxDays, allowHalfDay: flag(b.allowHalfDay, true), requiresAttachment, attachmentAfterDays };
  const before = existing && existing.toObject(), wasActive = l.active;
  const changed = existing ? Object.keys(next).filter((k) => String(before[k]) !== String(next[k])) : [];
  if (typeof b.active === 'boolean') l.active = b.active;
  Object.assign(l, next);
  try { await l.save(); } catch (e) { throw dupMsg(e, { code: 'Already exists', name: 'Already exists' }) || e; }
  if (!existing) await audit(req, 'Leave Type Created', { detail: detail(l.code) });
  else {
    if (changed.length) await audit(req, 'Leave Type Updated', { detail: detail(l.code, changed) });
    if (wasActive !== l.active) await audit(req, `Leave Type ${l.active ? 'Activated' : 'Deactivated'}`, { detail: detail(l.code) });
  }
  return leaveView(l);
};
const loadLeave = async (req) => {
  const l = isId(req.params.id) && (await LeaveType.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!l) throw new HttpError(404, 'Not found');
  return l;
};
router.post('/leave-types', can('leaveConfig'), async (req, res) => res.status(201).json(await saveLeave(req)));
router.put('/leave-types/:id', can('leaveConfig'), async (req, res) => res.json(await saveLeave(req, await loadLeave(req))));

// ======================================================================
// Approval workflows (definition only; reusable by leave, regularization, payroll, ...)
// ======================================================================
const REQUEST_TYPES = ['leave', 'attendance_regularization', 'employee_request', 'payroll', 'separation', 'job_requisition', 'other'];
const APPROVERS = ['reporting_manager', 'hr_manager', 'department_head', 'business_unit_head', 'role', 'employee'];
const APPROVER_ROLES = ['hr_admin', 'super_admin'];

const wfView = (w, people) => ({
  id: w._id, name: w.name, requestType: w.requestType, active: w.active,
  levels: [...w.levels].sort((a, b) => a.sequence - b.sequence).map((l) => ({ sequence: l.sequence, approverType: l.approverType, role: l.role, approverId: l.approverId, approver: people?.get(String(l.approverId)), active: l.active })),
});
const approverNames = async (org, ws) => {
  const ids = ws.flatMap((w) => w.levels.map((l) => l.approverId)).filter(Boolean);
  const ps = await Employee.find({ organizationId: org, _id: { $in: ids } }).select('employeeId firstName lastName').lean();
  return new Map(ps.map((p) => [String(p._id), `${p.employeeId} - ${p.firstName} ${p.lastName}`]));
};
router.get('/approval-workflows', can('approvalWorkflows'), async (req, res) => {
  const { q, status, requestType } = req.query;
  const filter = { organizationId: req.org };
  if (status === 'active' || status === 'inactive') filter.active = status === 'active';
  if (REQUEST_TYPES.includes(requestType)) filter.requestType = requestType;
  if (q) filter.name = { $regex: esc(str(q).slice(0, 100)), $options: 'i' };
  const items = await ApprovalWorkflow.find(filter).sort({ requestType: 1, name: 1 }).lean();
  const people = await approverNames(req.org, items);
  res.json(items.map((w) => wfView(w, people)));
});
const saveWorkflow = async (req, existing) => {
  const b = req.body, errors = {};
  const name = str(b.name);
  if (!name || name.length > 80) errors.name = 'Required (max 80 characters)';
  if (!REQUEST_TYPES.includes(b.requestType)) errors.requestType = 'Select a request type';
  const raw = Array.isArray(b.levels) ? b.levels : [];
  if (!raw.length || raw.length > 10) errors.levels = 'Add between 1 and 10 approval levels';
  const levels = [];
  if (!errors.levels) {
    for (const l of raw) {
      const seq = num(l?.sequence, 1, 99, true);
      if (seq === null || !APPROVERS.includes(l.approverType)) { errors.levels = 'Each level needs a sequence number and an approver'; break; }
      const lv = { sequence: seq, approverType: l.approverType, active: flag(l.active, true) };
      if (l.approverType === 'role') { if (APPROVER_ROLES.includes(l.role)) lv.role = l.role; else { errors.levels = 'Choose a role for role-based levels'; break; } }
      if (l.approverType === 'employee') {
        if (isId(l.approverId) && (await Employee.exists({ _id: l.approverId, organizationId: req.org, employmentStatus: { $nin: FORMER } }))) lv.approverId = l.approverId;
        else { errors.levels = 'Choose a valid employee for each named approver'; break; }
      }
      levels.push(lv);
    }
    if (!errors.levels && new Set(levels.map((l) => l.sequence)).size !== levels.length) errors.levels = 'Sequence numbers must be unique';
    if (!errors.levels && !levels.some((l) => l.active)) errors.levels = 'At least one level must be active';
  }
  if (Object.keys(errors).length) throw bad(errors);
  levels.sort((a, b) => a.sequence - b.sequence);
  const w = existing || new ApprovalWorkflow({ organizationId: req.org });
  const next = { name, requestType: b.requestType, levels };
  const before = existing && existing.toObject();
  const lv = (ls) => JSON.stringify(ls.map((l) => [l.sequence, l.approverType, l.role || '', String(l.approverId || ''), l.active]));
  const changed = existing ? [...(before.name !== name ? ['name'] : []), ...(before.requestType !== b.requestType ? ['requestType'] : []),
    ...(lv([...before.levels].sort((x, y) => x.sequence - y.sequence)) !== lv(levels) ? ['levels'] : [])] : [];
  const wasActive = w.active;
  if (typeof b.active === 'boolean') w.active = b.active;
  if (wasActive !== w.active) changed.push('active');
  w.set(next);
  try { await w.save(); } catch (e) { throw dupMsg(e, { requestType: 'An active workflow already exists for this request type' }) || e; }
  if (!existing) await audit(req, 'Approval Workflow Created', { detail: `Type: ${w.requestType}; Levels: ${levels.length}` });
  else if (changed.length) await audit(req, 'Approval Workflow Updated', { detail: `Type: ${w.requestType}; Fields: ${changed.join(', ')}` });
  return wfView(w, await approverNames(req.org, [w]));
};
router.post('/approval-workflows', can('approvalWorkflows'), async (req, res) => res.status(201).json(await saveWorkflow(req)));
router.put('/approval-workflows/:id', can('approvalWorkflows'), async (req, res) => {
  const w = isId(req.params.id) && (await ApprovalWorkflow.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!w) throw new HttpError(404, 'Not found');
  res.json(await saveWorkflow(req, w));
});

module.exports = router;
module.exports.chainFor = chainFor;
module.exports.saveMaster = saveMaster; // the Import Center's org-structure imports
module.exports.KIND = KIND;
module.exports.currentRules = currentRules;
