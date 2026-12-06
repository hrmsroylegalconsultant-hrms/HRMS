const mongoose = require('mongoose');
const { tenantScope } = require('./tenantScope');
mongoose.plugin(tenantScope); // every model with an organizationId path is tenant-scoped (see tenantScope.js); must precede model definitions
const { Schema } = mongoose;
const ObjectId = Schema.Types.ObjectId;
const org = { type: ObjectId, ref: 'Organization', required: true, index: true };

const Organization = mongoose.model('Organization', new Schema({
  name: { type: String, required: true },
  code: { type: String, required: true, unique: true },
  subdomain: { type: String, lowercase: true, trim: true, match: /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/ }, // {subdomain}.hrms.theroylegalconsultant.com; unique via the partial index below (older orgs get one from the tenancy migration)
  legalName: String, primaryContact: String, primaryEmail: { type: String, lowercase: true, trim: true }, phone: String,
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  country: { type: String, default: 'India' }, currency: { type: String, default: 'INR' }, timezone: { type: String, default: 'Asia/Kolkata' }, logo: String,
  financialYearStartMonth: { type: Number, default: 4 }, // 1-12; 4 = April-March
  dateFormat: { type: String, default: 'DD/MM/YYYY' }, timeFormat: { type: String, default: '12h' },
  weekStartDay: { type: Number, default: 1 }, // 0 = Sunday
  defaultWorkingDays: { type: [Number], default: [1, 2, 3, 4, 5] },
  defaultHolidayCalendarId: { type: ObjectId, ref: 'HolidayCalendar' },
}, { timestamps: true }).index({ subdomain: 1 }, { unique: true, partialFilterExpression: { subdomain: { $type: 'string' } } }));

// Atomic per-org sequence (employee IDs)
const Counter = mongoose.model('Counter', new Schema({ _id: String, seq: { type: Number, default: 0 } }));

const User = mongoose.model('User', new Schema({
  organizationId: org,
  email: { type: String, required: true, lowercase: true, trim: true }, // unique per organization (index below), not globally
  name: { type: String, required: true },
  passwordHash: { type: String, required: true },
  role: { type: String, enum: ['super_admin', 'hr_admin', 'manager', 'employee', 'hiring_manager', 'recruiter'], required: true },
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  isPrimary: { type: Boolean, default: false },
  employeeId: { type: ObjectId, ref: 'Employee' },
  lastLoginAt: Date,
  mustChangePassword: { type: Boolean, default: false },
  totpEnabled: { type: Boolean, default: false },
  totpSecretEnc: String,
  totpPendingEnc: String,
  failedAttempts: { type: Number, default: 0 },
  lockUntil: Date,
  resetTokenHash: String,
  resetExpires: Date,
}, { timestamps: true }).index({ organizationId: 1, email: 1 }, { unique: true }));

const Session = mongoose.model('Session', new Schema({
  organizationId: { type: ObjectId, ref: 'Organization', index: true }, // a session only works on its own organization's host
  tokenHash: { type: String, unique: true },
  userId: { type: ObjectId, ref: 'User', index: true },
  mode: { type: String, enum: ['admin', 'employee'], default: 'admin' },
  mfaVerified: { type: Boolean, default: false },
  expiresAt: { type: Date, expires: 0 },
}));

// Platform identities live apart from tenant Users: no organizationId, own sessions, own audit trail.
const PlatformAdmin = mongoose.model('PlatformAdmin', new Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true },
  passwordHash: { type: String, required: true },
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  lastLoginAt: Date, failedAttempts: { type: Number, default: 0 }, lockUntil: Date, resetTokenHash: String, resetExpires: Date,
}, { timestamps: true }));
const PlatformSession = mongoose.model('PlatformSession', new Schema({
  tokenHash: { type: String, unique: true },
  adminId: { type: ObjectId, ref: 'PlatformAdmin', index: true },
  expiresAt: { type: Date, expires: 0 },
}));
// targetOrgId / sourceOrgId are deliberately not called organizationId: platform entries span organizations.
const PlatformAuditLog = mongoose.model('PlatformAuditLog', new Schema({
  adminId: { type: ObjectId, ref: 'PlatformAdmin' }, actor: String, // actor: admin name, or the attempted email for failed attempts; never a password or token
  action: { type: String, required: true, index: true }, detail: String,
  targetOrgId: { type: ObjectId, index: true }, sourceOrgId: ObjectId,
  at: { type: Date, default: Date.now, index: true },
}));

// One collection for the small org-structure lists. Kind-specific rules live in routes/config.js.
const KINDS = ['department', 'subDepartment', 'designation', 'jobLevel', 'location', 'businessUnit', 'employeeType'];
const Master = mongoose.model('Master', (() => {
  const s = new Schema({
    organizationId: org,
    kind: { type: String, required: true, enum: KINDS },
    name: { type: String, required: true, trim: true },
    code: String,
    description: String,
    active: { type: Boolean, default: true },
    headId: { type: ObjectId, ref: 'Employee' },        // department / business unit head
    parentId: { type: ObjectId, ref: 'Master' },        // sub-department -> department
    departmentId: { type: ObjectId, ref: 'Master' },    // designation -> department
    jobLevelId: { type: ObjectId, ref: 'Master' },      // designation -> job level
    address: String, city: String, state: String, country: String, pincode: String, // location
  }, { timestamps: true });
  s.index({ organizationId: 1, kind: 1, name: 1 }, { unique: true });
  s.index({ organizationId: 1, kind: 1, code: 1 }, { unique: true, partialFilterExpression: { code: { $type: 'string' } } });
  return s;
})());

const HolidayCalendar = mongoose.model('HolidayCalendar', (() => {
  const s = new Schema({
    organizationId: org,
    name: { type: String, required: true, trim: true },
    year: Number,
    locationId: { type: ObjectId, ref: 'Master' }, // empty = applies to every location
    active: { type: Boolean, default: true },
    holidays: [{
      name: { type: String, required: true, trim: true },
      date: { type: Date, required: true },
      type: { type: String, enum: ['national', 'regional', 'company', 'optional'], required: true },
      locationId: { type: ObjectId, ref: 'Master' },
      description: String,
      active: { type: Boolean, default: true },
    }],
  }, { timestamps: true });
  s.index({ organizationId: 1, name: 1 }, { unique: true });
  return s;
})());

const AttendanceCode = mongoose.model('AttendanceCode', (() => {
  const s = new Schema({
    organizationId: org,
    code: { type: String, required: true }, name: { type: String, required: true, trim: true },
    category: { type: String, enum: ['present', 'absent', 'half_day', 'leave', 'weekly_off', 'holiday'], required: true },
    description: String, active: { type: Boolean, default: true },
  }, { timestamps: true });
  s.index({ organizationId: 1, code: 1 }, { unique: true });
  return s;
})());

const AttendanceConfig = mongoose.model('AttendanceConfig', new Schema({
  organizationId: { ...org, unique: true },
  workingDays: [Number], weeklyOff: [Number],
  shiftStart: String, shiftEnd: String,              // HH:MM
  gracePeriodMinutes: Number,
  lateComing: { allowedPerMonth: Number, action: String },
  earlyLeaving: { allowedPerMonth: Number, action: String },
  minimumWorkingHours: Number, halfDayHours: Number, fullDayHours: Number,
}, { timestamps: true }));

const LeaveType = mongoose.model('LeaveType', (() => {
  const s = new Schema({
    organizationId: org,
    name: { type: String, required: true, trim: true }, code: { type: String, required: true },
    paid: { type: Boolean, default: true },
    annualEntitlement: { type: Number, default: 0 },
    accrualFrequency: { type: String, enum: ['none', 'monthly', 'quarterly', 'half_yearly', 'yearly'], default: 'yearly' },
    carryForward: { type: Boolean, default: false }, maxCarryForward: { type: Number, default: 0 },
    encashmentAllowed: { type: Boolean, default: false }, requiresApproval: { type: Boolean, default: true },
    minDays: { type: Number, default: 0.5 }, maxDays: { type: Number, default: 0 }, // per request; maxDays 0 = no limit
    allowHalfDay: { type: Boolean, default: true },
    requiresAttachment: { type: Boolean, default: false }, attachmentAfterDays: { type: Number, default: 0 }, // attachment needed when days > attachmentAfterDays
    active: { type: Boolean, default: true },
  }, { timestamps: true });
  s.index({ organizationId: 1, code: 1 }, { unique: true });
  s.index({ organizationId: 1, name: 1 }, { unique: true });
  return s;
})());

// Minimal per-employee, per-day records (no apply/approve/calculation engine yet)
const dayRecord = (extra) => {
  const s = new Schema({ organizationId: org, employee: { type: ObjectId, ref: 'Employee', required: true }, date: { type: Date, required: true }, ...extra }, { timestamps: true });
  s.index({ organizationId: 1, employee: 1, date: 1 }, { unique: true });
  return s;
};
const LeaveRecord = mongoose.model('LeaveRecord', dayRecord({ leaveTypeId: { type: ObjectId, ref: 'LeaveType', required: true } }));
const AttendanceRecord = mongoose.model('AttendanceRecord', dayRecord({ codeId: { type: ObjectId, ref: 'AttendanceCode', required: true } }));

// One active workflow per request type; levels run in `sequence` order.
const ApprovalWorkflow = mongoose.model('ApprovalWorkflow', (() => {
  const s = new Schema({
    organizationId: org,
    name: { type: String, required: true, trim: true },
    requestType: { type: String, required: true, enum: ['leave', 'attendance_regularization', 'employee_request', 'payroll', 'separation', 'job_requisition', 'other'] },
    active: { type: Boolean, default: true },
    levels: [{
      sequence: { type: Number, required: true },
      approverType: { type: String, required: true, enum: ['reporting_manager', 'hr_manager', 'department_head', 'business_unit_head', 'role', 'employee'] },
      role: String, approverId: { type: ObjectId, ref: 'Employee' },
      active: { type: Boolean, default: true },
    }],
  }, { timestamps: true });
  s.index({ organizationId: 1, requestType: 1 }, { unique: true, partialFilterExpression: { active: true } });
  return s;
})());

// Statuses of people who have left: kept for history, hidden from active lists and pickers
const FORMER = ['inactive', 'resigned', 'terminated'];
const empRef = (kind) => ({ type: ObjectId, ref: 'Master' });
const Employee = mongoose.model('Employee', (() => {
  const s = new Schema({
    organizationId: org,
    employeeId: { type: String, required: true, immutable: true },
    profilePicture: String,
    firstName: { type: String, required: true, trim: true },
    middleName: String,
    lastName: { type: String, required: true, trim: true },
    preferredName: String,
    dateOfBirth: Date,
    gender: { type: String, enum: ['male', 'female', 'other'] },
    maritalStatus: { type: String, enum: ['single', 'married', 'divorced', 'widowed', 'other'] },
    bloodGroup: { type: String, enum: ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'] },
    nationality: String,
    officialEmail: { type: String, required: true, lowercase: true, trim: true },
    personalEmail: { type: String, lowercase: true, trim: true },
    mobile: String, alternatePhone: String,
    dateOfJoining: { type: Date, required: true },
    confirmationDate: Date,
    employmentStatus: { type: String, enum: ['active', 'probation', 'notice_period', 'on_hold', 'resigned', 'terminated', 'inactive'], default: 'active' },
    employeeTypeId: empRef(), departmentId: empRef(), subDepartmentId: empRef(), designationId: empRef(), jobLevelId: empRef(), locationId: empRef(), businessUnitId: empRef(),
    holidayCalendarId: { type: ObjectId, ref: 'HolidayCalendar' },
    reportingManagerId: { type: ObjectId, ref: 'Employee' },
    hrManagerId: { type: ObjectId, ref: 'Employee' },
    weeklyOffOverride: { type: [Number], default: undefined }, // Phase 5: undefined = follow the shift / organization
    currentAddress: String, currentCity: String, currentState: String, currentCountry: String, currentPincode: String,
    permanentAddress: String, permanentCity: String, permanentState: String, permanentCountry: String, permanentPincode: String,
    permanentSameAsCurrent: { type: Boolean, default: false },
    emergencyContacts: [{ _id: false, name: { type: String, required: true }, relationship: String, phone: { type: String, required: true }, alternatePhone: String, address: String }],
    // Aadhaar/PAN: only ciphertext + a non-secret display hint are stored
    aadhaarEnc: String, aadhaarHint: String, // hint = last 4 digits
    panEnc: String, panHint: String,         // hint = the 4 digits in the middle
    aadhaarIdx: String, panIdx: String, // HMAC blind indexes: enforce one Aadhaar/PAN per employee per org
    // Phase 2: statutory identifiers and exemptions. Managed only through the Super Admin tax screen; never part of the normal employee payload.
    statutoryInfo: { _id: false, uan: String, pfNumber: String, esiNumber: String, pfExempt: { type: Boolean, default: false }, esiExempt: { type: Boolean, default: false }, ptExempt: { type: Boolean, default: false }, note: String },
    payrollEligible: { type: Boolean, default: true }, // Super Admin can hold an employee out of payroll (with a reason, audited)
    bank: { _id: false, name: String, accountHint: String, ifsc: String, accountEnc: String }, // accountHint: last digits, read by the payroll bank check; accountEnc: the full number, encrypted, read only by the bank file (Payroll Phase 4)
    recruitment: { _id: false, candidateId: ObjectId, applicationId: ObjectId, offerId: ObjectId, requisitionId: ObjectId, onboardingCaseId: ObjectId }, // set when the employee was created from a candidate (Recruitment Phase 4)
    searchText: { type: String, index: true },
    contactText: String, // personal email + phone; searchable by HR/Admin only
  }, { timestamps: true });
  s.index({ organizationId: 1, employeeId: 1 }, { unique: true });
  s.index({ organizationId: 1, officialEmail: 1 }, { unique: true });
  // Phase 8: reports filter on these
  for (const f of ['departmentId', 'designationId', 'locationId', 'businessUnitId', 'employeeTypeId', 'reportingManagerId', 'employmentStatus']) s.index({ organizationId: 1, [f]: 1 });
  for (const f of ['aadhaarIdx', 'panIdx']) s.index({ organizationId: 1, [f]: 1 }, { unique: true, partialFilterExpression: { [f]: { $type: 'string' } } });
  s.pre('validate', function () {
    this.searchText = [this.employeeId, this.firstName, this.middleName, this.lastName, this.preferredName, this.officialEmail].filter(Boolean).join(' ').toLowerCase();
    this.contactText = [this.personalEmail, this.mobile, this.mobile?.replace(/\D/g, '')].filter(Boolean).join(' ').toLowerCase();
  });
  return s;
})());

// Identity documents. The number is always encrypted (like Aadhaar/PAN on the employee); the file is encrypted on disk
// under a random name and never served from a public folder. Neither ever appears in audit logs.
const EmployeeDocument = mongoose.model('EmployeeDocument', new Schema({
  organizationId: org,
  employee: { type: ObjectId, ref: 'Employee', required: true, index: true },
  employeeCode: { type: String, required: true },
  type: { type: String, required: true, enum: ['aadhaar', 'pan', 'passport', 'driving_licence', 'voter_id', 'other'] },
  numberEnc: String, numberHint: String,
  issueDate: Date, expiryDate: Date, notes: String,
  employeeVisible: { type: Boolean, default: true }, // when false, only HR/Admin can see it
  file: { key: String, name: String, mime: String, size: Number },
}, { timestamps: true }));

const PreviousEmployment = mongoose.model('PreviousEmployment', new Schema({
  organizationId: org,
  employee: { type: ObjectId, ref: 'Employee', required: true, index: true },
  employeeCode: { type: String, required: true },
  employer: { type: String, required: true, trim: true },
  designation: String, employmentType: String,
  dateOfJoining: Date, dateOfLeaving: Date,
  lastDrawnSalary: Number, reasonForLeaving: String, location: String,
  previousEmployeeId: String, contactPerson: String, contactPhone: String, contactEmail: String, notes: String,
}, { timestamps: true }));

// Audit entries carry no free-form values: `detail` is built from field *names* only.
const AuditLog = mongoose.model('AuditLog', new Schema({
  organizationId: org,
  userId: ObjectId, userName: String,
  employeeId: ObjectId, employeeCode: String, employeeName: String,
  action: { type: String, required: true },
  detail: String,
  reason: String, payrollMonth: String, // payroll actions: why, and which period
  at: { type: Date, default: Date.now, index: true },
}));

const Notification = mongoose.model('Notification', new Schema({
  organizationId: org,
  userId: { type: ObjectId, index: true }, // null = visible to all admins
  audience: { type: String, enum: ['admins', 'user'], default: 'user' },
  title: String, message: String, read: { type: Boolean, default: false },
  at: { type: Date, default: Date.now },
}));

// ---------- Phase 4: attendance engine ----------
const SOURCES = ['web', 'mobile', 'biometric', 'api', 'sql', 'sftp', 'manual', 'import'];
const ATT_STATUSES = ['present', 'absent', 'half_day', 'weekly_off', 'holiday', 'leave', 'wfh', 'on_duty', 'missed_punch'];
// One row per employee per shift date. Hours are derived from the active punches; `statusOverride` is a manual/approved decision.
const Attendance = mongoose.model('Attendance', (() => {
  const s = new Schema({
    organizationId: org,
    employee: { type: ObjectId, ref: 'Employee', required: true },
    date: { type: Date, required: true }, // the shift's date (org-local calendar day, stored at 00:00 UTC)
    // Snapshot of the shift the day was worked under, so later shift changes never alter old days. Rows from before Phase 5 carry only name/start/end/overnight.
    shift: { _id: false, shiftId: ObjectId, code: String, name: String, kind: String, start: String, end: String, overnight: Boolean, flexible: Boolean, graceMinutes: Number,
      breakMinutes: Number, minimumWorkingHours: Number, halfDayHours: Number, fullDayHours: Number, lateComing: { _id: false, allowedPerMonth: Number, action: String }, earlyLeaving: { _id: false, allowedPerMonth: Number, action: String } },
    checkIn: Date, checkOut: Date,
    totalHours: { type: Number, default: 0 }, effectiveHours: { type: Number, default: 0 }, breakHours: { type: Number, default: 0 },
    lateByMinutes: { type: Number, default: 0 }, earlyByMinutes: { type: Number, default: 0 },
    status: { type: String, enum: ATT_STATUSES, required: true },
    statusOverride: { type: String, enum: ATT_STATUSES },
    source: { type: String, enum: SOURCES, default: 'web' },
    remarks: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, employee: 1, date: 1 }, { unique: true });
  s.index({ organizationId: 1, date: 1 });
  return s;
})());

// Punches are append-only. A correction supersedes the old punch (kept, with who/when/why) and adds a new one.
const AttendancePunch = mongoose.model('AttendancePunch', (() => {
  const s = new Schema({
    organizationId: org,
    employee: { type: ObjectId, ref: 'Employee', required: true },
    attendance: { type: ObjectId, ref: 'Attendance', required: true, index: true },
    type: { type: String, enum: ['in', 'break_out', 'break_in', 'out'], required: true },
    at: { type: Date, required: true },
    source: { type: String, enum: SOURCES, required: true },
    active: { type: Boolean, default: true },
    createdBy: ObjectId, // User
    // set on the original when a correction replaces it
    supersededAt: Date, supersededBy: ObjectId, supersedeReason: String, replacedBy: { type: ObjectId, ref: 'AttendancePunch' },
    // set on the new punch
    typeAuto: Boolean, // Phase 7: an imported punch with no in/out marker; its type is assigned by order within the day
    replaces: { type: ObjectId, ref: 'AttendancePunch' }, regularization: { type: ObjectId, ref: 'Regularization' }, reason: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, employee: 1, at: -1 });
  return s;
})());

const REG_TYPES = ['missing_checkin', 'missing_checkout', 'wrong_punch', 'wrong_status'];
const Regularization = mongoose.model('Regularization', (() => {
  const s = new Schema({
    organizationId: org,
    employee: { type: ObjectId, ref: 'Employee', required: true },
    date: { type: Date, required: true },
    type: { type: String, enum: REG_TYPES, required: true },
    requestedCheckIn: Date, requestedCheckOut: Date,
    requestedStatus: { type: String, enum: ATT_STATUSES },
    reason: { type: String, required: true }, remarks: String,
    attachment: { _id: false, key: String, name: String, mime: String, size: Number },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    workflow: { type: ObjectId, ref: 'ApprovalWorkflow' },
    // Approvers resolved from the workflow when the request is raised; `employee` null + `role` set = HR/Admin level
    levels: [{
      _id: false, sequence: Number, approverType: String, approver: { type: ObjectId, ref: 'Employee' }, role: String,
      status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
      actedBy: ObjectId, actedByName: String, actedAt: Date, comment: String,
    }],
  }, { timestamps: true });
  s.index({ organizationId: 1, employee: 1, date: 1 });
  s.index({ organizationId: 1, status: 1 });
  s.index({ organizationId: 1, date: 1 }); // Phase 8 reports
  return s;
})());

// Separation: resignation (employee-raised, approved through the 'separation' workflow) or retirement/termination (HR-raised).
// On approval the employee moves to notice period; HR then clears each department and completes the exit on/after the last working day.
const SEP_TYPES = ['resignation', 'retirement', 'termination'];
const CLEARANCE = ['it', 'finance', 'admin', 'hr'];
const Separation = mongoose.model('Separation', (() => {
  const s = new Schema({
    organizationId: org,
    employee: { type: ObjectId, ref: 'Employee', required: true },
    type: { type: String, enum: SEP_TYPES, required: true },
    reason: { type: String, required: true },
    reasonId: { type: ObjectId, ref: 'SeparationReason' },
    onBehalf: Boolean, raisedByName: String, // HR resigned or terminated on the employee's behalf
    customWorkflow: { type: ObjectId, ref: 'SeparationWorkflow' }, customWorkflowName: String,
    outcomes: Schema.Types.Mixed, // the custom workflow's onApproved / onRejected actions, frozen when the separation was raised
    requestedLwd: { type: Date, required: true }, lastWorkingDay: { type: Date, required: true },
    prevStatus: String, // employment status to restore if the separation is withdrawn
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'withdrawn', 'completed'], default: 'pending' },
    workflow: { type: ObjectId, ref: 'ApprovalWorkflow' },
    levels: [{
      _id: false, sequence: Number, approverType: String, approver: { type: ObjectId, ref: 'Employee' }, role: String,
      status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
      actedBy: ObjectId, actedByName: String, actedAt: Date, comment: String,
    }],
    clearance: [{ _id: false, key: { type: String, enum: CLEARANCE }, cleared: { type: Boolean, default: false }, byName: String, at: Date, remarks: String }],
    completedAt: Date,
  }, { timestamps: true });
  s.index({ organizationId: 1, employee: 1, status: 1 });
  s.index({ organizationId: 1, status: 1 });
  return s;
})());

// ---------- Phase 5: shifts ----------
const SHIFT_TYPES = ['fixed', 'overnight', 'flexible'];
const ruleSchema = { _id: false, allowedPerMonth: Number, action: String };
const Shift = mongoose.model('Shift', (() => {
  const s = new Schema({
    organizationId: org,
    name: { type: String, required: true, trim: true }, code: { type: String, required: true },
    type: { type: String, enum: SHIFT_TYPES, required: true },
    startTime: String, endTime: String,           // HH:MM; absent for flexible shifts
    breakMinutes: { type: Number, default: 0 },
    workingHours: { type: Number, required: true }, // hours for a full day
    minimumWorkingHours: { type: Number, required: true }, halfDayHours: { type: Number, required: true },
    graceMinutes: { type: Number, default: 0 },
    lateComing: ruleSchema, earlyLeaving: ruleSchema,
    lateLopAfter: Number, // late days in a month that cost one full day's pay (for payroll); unset = none
    weeklyOff: { type: [Number], default: undefined }, // undefined = follow the organization's weekly off
    active: { type: Boolean, default: true },
  }, { timestamps: true });
  s.index({ organizationId: 1, code: 1 }, { unique: true });
  s.index({ organizationId: 1, name: 1 }, { unique: true });
  return s;
})());

// A rotation cycles through `steps` (shifts, in order); each step lasts `periodLength` days or weeks, counted from `startDate`.
const ShiftRotation = mongoose.model('ShiftRotation', (() => {
  const s = new Schema({
    organizationId: org,
    name: { type: String, required: true, trim: true },
    unit: { type: String, enum: ['days', 'weeks'], default: 'weeks' }, periodLength: { type: Number, default: 1 },
    startDate: { type: Date, required: true },
    steps: [{ _id: false, shift: { type: ObjectId, ref: 'Shift', required: true } }],
    active: { type: Boolean, default: true },
  }, { timestamps: true });
  s.index({ organizationId: 1, name: 1 }, { unique: true });
  return s;
})());

// Effective-dated: one shift or rotation applies to an employee over [effectiveFrom, effectiveTo]. Never deleted; a replaced
// assignment is cut short (or marked superseded) so the full history stays.
const ShiftAssignment = mongoose.model('ShiftAssignment', (() => {
  const s = new Schema({
    organizationId: org,
    employee: { type: ObjectId, ref: 'Employee', required: true },
    shift: { type: ObjectId, ref: 'Shift' }, rotation: { type: ObjectId, ref: 'ShiftRotation' }, // exactly one is set
    effectiveFrom: { type: Date, required: true }, effectiveTo: Date,
    status: { type: String, enum: ['active', 'superseded'], default: 'active' },
    createdBy: ObjectId, createdByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, employee: 1, effectiveFrom: 1 });
  s.index({ organizationId: 1, rotation: 1 });
  return s;
})());

// Append-only log: one entry per employee per assignment / change / removal.
const ShiftChange = mongoose.model('ShiftChange', (() => {
  const s = new Schema({
    organizationId: org,
    employee: { type: ObjectId, ref: 'Employee', required: true },
    kind: { type: String, enum: ['assigned', 'changed', 'removed'], required: true },
    previousLabel: String, newLabel: String,
    effectiveFrom: { type: Date, required: true }, effectiveTo: Date,
    bulk: Boolean, remark: String,
    changedBy: ObjectId, changedByName: String, changedAt: { type: Date, default: Date.now },
  });
  s.index({ organizationId: 1, employee: 1, changedAt: -1 });
  return s;
})());

// Lock a date (YYYY-MM-DD) or a month (YYYY-MM): nobody edits attendance in it until an authorized user unlocks it.
const AttendanceLock = mongoose.model('AttendanceLock', (() => {
  const s = new Schema({
    organizationId: org,
    scope: { type: String, enum: ['date', 'month'], required: true },
    key: { type: String, required: true },
    active: { type: Boolean, default: true },
    reason: { type: String, required: true },
    lockedBy: ObjectId, lockedByName: String, lockedAt: { type: Date, default: Date.now },
    unlockedBy: ObjectId, unlockedByName: String, unlockedAt: Date, unlockReason: String,
  });
  s.index({ organizationId: 1, key: 1 }, { unique: true, partialFilterExpression: { active: true } });
  return s;
})());

// Manual / regularization changes to a day, with the values before and after (original punches are kept in AttendancePunch).
const AttendanceChange = mongoose.model('AttendanceChange', (() => {
  const s = new Schema({
    organizationId: org,
    employee: { type: ObjectId, ref: 'Employee', required: true },
    date: { type: Date, required: true },
    kind: { type: String, enum: ['manual', 'regularization', 'deleted'], required: true },
    changes: [{ _id: false, field: String, from: String, to: String }],
    reason: String,
    by: ObjectId, byName: String, at: { type: Date, default: Date.now },
  });
  s.index({ organizationId: 1, employee: 1, at: -1 });
  return s;
})());

// ---------- Phase 6: leave management ----------
// A policy applies to employees matching every non-empty criterion; its rules override the leave type's defaults for the leave types it lists.
const LeavePolicy = mongoose.model('LeavePolicy', (() => {
  const s = new Schema({
    organizationId: org,
    name: { type: String, required: true, trim: true }, description: String,
    active: { type: Boolean, default: true },
    employeeTypeIds: [{ type: ObjectId, ref: 'Master' }], departmentIds: [{ type: ObjectId, ref: 'Master' }], locationIds: [{ type: ObjectId, ref: 'Master' }],
    gender: { type: String, enum: ['any', 'male', 'female', 'other'], default: 'any' },
    workflowId: { type: ObjectId, ref: 'ApprovalWorkflow' }, // empty = the active leave workflow
    rules: [{
      _id: false, leaveTypeId: { type: ObjectId, ref: 'LeaveType', required: true },
      entitlement: Number, accrualFrequency: String, carryForward: Boolean, maxCarryForward: Number, encashmentAllowed: Boolean, // unset = inherit from the leave type
      allowNegative: { type: Boolean, default: false }, countHolidays: { type: Boolean, default: false }, countWeeklyOffs: { type: Boolean, default: false },
      minServiceMonths: { type: Number, default: 0 }, allowedInProbation: { type: Boolean, default: true },
    }],
  }, { timestamps: true });
  s.index({ organizationId: 1, name: 1 }, { unique: true });
  return s;
})());

const LEAVE_STATUSES = ['draft', 'pending', 'approved', 'rejected', 'cancelled'];
const LeaveRequest = mongoose.model('LeaveRequest', (() => {
  const s = new Schema({
    organizationId: org,
    requestNo: { type: String, required: true },
    employee: { type: ObjectId, ref: 'Employee', required: true },
    leaveType: { type: ObjectId, ref: 'LeaveType', required: true },
    leaveCode: String, paid: Boolean, // snapshot, so later leave-type edits never rewrite history
    fromDate: { type: Date, required: true }, toDate: { type: Date, required: true },
    year: Number, // leave year; a request never spans two
    halfDay: { type: Boolean, default: false }, halfDaySession: { type: String, enum: ['first', 'second'] },
    days: { type: Number, required: true },
    dates: [{ _id: false, date: Date, weight: Number }], // the days that count, for the calendar and attendance
    holidays: [{ _id: false, date: Date, name: String }], weeklyOffs: [Date],
    reason: { type: String, required: true },
    attachment: { _id: false, key: String, name: String, mime: String, size: Number },
    status: { type: String, enum: LEAVE_STATUSES, required: true },
    allowNegative: Boolean, held: { type: Boolean, default: false }, // held: days currently sit in the balance's Pending bucket
    workflow: { type: ObjectId, ref: 'ApprovalWorkflow' },
    levels: [{
      _id: false, sequence: Number, approverType: String, approver: { type: ObjectId, ref: 'Employee' }, role: String,
      status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
      actedBy: ObjectId, actedByName: String, actedAt: Date, comment: String,
    }],
    submittedAt: Date, decidedAt: Date, rejectionReason: String,
    cancelledAt: Date, cancelledBy: ObjectId, cancelledByName: String, cancelReason: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, requestNo: 1 }, { unique: true });
  s.index({ organizationId: 1, fromDate: 1, toDate: 1 }); // Phase 8 reports
  s.index({ organizationId: 1, employee: 1, fromDate: 1 });
  s.index({ organizationId: 1, status: 1 });
  return s;
})());

// One balance per employee, leave type and leave year. The buckets only ever change through a LeaveTransaction (see leave.js).
const LeaveBalance = mongoose.model('LeaveBalance', (() => {
  const s = new Schema({
    organizationId: org,
    employee: { type: ObjectId, ref: 'Employee', required: true },
    leaveType: { type: ObjectId, ref: 'LeaveType', required: true },
    year: { type: Number, required: true },
    opening: { type: Number, default: 0 }, accrued: { type: Number, default: 0 }, adjusted: { type: Number, default: 0 }, carriedForward: { type: Number, default: 0 },
    used: { type: Number, default: 0 }, pending: { type: Number, default: 0 },
    encashed: { type: Number, default: 0 }, expired: { type: Number, default: 0 }, carriedOut: { type: Number, default: 0 },
  }, { timestamps: true });
  s.index({ organizationId: 1, employee: 1, leaveType: 1, year: 1 }, { unique: true });
  s.index({ organizationId: 1, year: 1, leaveType: 1 }); // Phase 8 reports
  return s;
})());

const TXN_TYPES = ['opening', 'accrual', 'leave_pending', 'leave_released', 'leave_used', 'leave_cancelled', 'adjustment', 'carry_forward', 'encashment', 'expiry'];
// Append-only ledger. `amount` is the change to the available balance; `idem` makes automatic postings (accrual, carry forward) safe to repeat.
const LeaveTransaction = mongoose.model('LeaveTransaction', (() => {
  const s = new Schema({
    organizationId: org,
    employee: { type: ObjectId, ref: 'Employee', required: true },
    leaveType: { type: ObjectId, ref: 'LeaveType', required: true },
    year: { type: Number, required: true },
    type: { type: String, enum: TXN_TYPES, required: true },
    date: { type: Date, required: true },
    amount: { type: Number, required: true }, balanceAfter: Number,
    reason: String, request: { type: ObjectId, ref: 'LeaveRequest' }, idem: String,
    createdBy: ObjectId, createdByName: String,
  }, { timestamps: { createdAt: true, updatedAt: false } });
  s.index({ organizationId: 1, employee: 1, leaveType: 1, year: 1, createdAt: 1 });
  s.index({ organizationId: 1, idem: 1 }, { unique: true, partialFilterExpression: { idem: { $type: 'string' } } });
  return s;
})());

// ---------- Phase 7: attendance integrations ----------
const INTEGRATION_TYPES = ['api', 'sql', 'sftp'];
const INTEGRATION_HEALTH = ['never_synced', 'connected', 'disconnected', 'auth_failed', 'sync_failed'];
// Connection details live in `config`; every secret (username, password, token, key) is in `credentials`, one AES-GCM blob that is never sent to a client or logged.
const AttendanceIntegration = mongoose.model('AttendanceIntegration', (() => {
  const s = new Schema({
    organizationId: org,
    name: { type: String, required: true },
    type: { type: String, enum: INTEGRATION_TYPES, required: true },
    vendor: { type: String, default: 'generic' },
    enabled: { type: Boolean, default: false },
    config: { type: Schema.Types.Mixed, default: {} },
    credentials: String,
    employeeMatch: { type: String, enum: ['both', 'mapping', 'employeeId'], default: 'both' },
    scheduleMinutes: { type: Number, default: 0 }, // 0 = no automatic sync
    cursor: { type: Schema.Types.Mixed, default: {} }, // incremental sync position (last date / id / files already read)
    health: { type: String, enum: INTEGRATION_HEALTH, default: 'never_synced' },
    lastError: String, lastSyncAt: Date, lastSuccessAt: Date, nextSyncAt: Date, testedAt: Date, testedOk: Boolean,
    syncing: Date, // set while a sync runs (lease); a stale value is ignored
    totals: { _id: false, processed: { type: Number, default: 0 }, imported: { type: Number, default: 0 }, errors: { type: Number, default: 0 } },
    createdBy: ObjectId,
  }, { timestamps: true });
  s.index({ organizationId: 1, name: 1 }, { unique: true });
  return s;
})());

// One row per sync run: what was read, what was imported, and the detailed errors.
const IntegrationSync = mongoose.model('IntegrationSync', (() => {
  const s = new Schema({
    organizationId: org,
    integration: { type: ObjectId, ref: 'AttendanceIntegration', required: true, index: true },
    integrationName: String,
    trigger: { type: String, enum: ['manual', 'scheduled', 'range', 'retry'], default: 'manual' },
    status: { type: String, enum: ['running', 'success', 'partial', 'failed'], default: 'running' },
    startedAt: { type: Date, default: Date.now }, endedAt: Date,
    from: String, to: String, // date range, when the sync was by range
    read: { type: Number, default: 0 }, imported: { type: Number, default: 0 }, duplicates: { type: Number, default: 0 }, unmapped: { type: Number, default: 0 }, invalid: { type: Number, default: 0 }, failed: { type: Number, default: 0 },
    errorMessage: String, // set when the sync as a whole failed
    problems: { type: [{ _id: false, ref: String, message: String }], default: [] }, // capped; per-record problems
    retryOf: { type: ObjectId, ref: 'IntegrationSync' },
    startedBy: ObjectId, startedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, startedAt: -1 });
  return s;
})());

// External (machine / system) employee id -> HRMS employee. `integration` empty = applies to every source.
const EmployeeMapping = mongoose.model('EmployeeMapping', (() => {
  const s = new Schema({
    organizationId: org,
    externalId: { type: String, required: true },
    employee: { type: ObjectId, ref: 'Employee', required: true, index: true },
    integration: { type: ObjectId, ref: 'AttendanceIntegration' },
    scope: { type: String, required: true }, // 'all' or the integration id: what makes (externalId, scope) unique
    note: String,
    createdBy: ObjectId,
  }, { timestamps: true });
  s.index({ organizationId: 1, scope: 1, externalId: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } }); // external ids are case-insensitive
  return s;
})());

// Every punch received from outside, kept so a repeat import is recognised (dedupKey) and so unmapped / failed ones can be reprocessed.
const EXTERNAL_PUNCH_STATUS = ['pending', 'imported', 'unmapped', 'failed', 'duplicate'];
const ExternalPunch = mongoose.model('ExternalPunch', (() => {
  const s = new Schema({
    organizationId: org,
    integration: { type: ObjectId, ref: 'AttendanceIntegration' },
    sync: { type: ObjectId, ref: 'IntegrationSync' },
    source: { type: String, enum: SOURCES, required: true },
    externalEmployeeId: { type: String, required: true },
    externalRecordId: String,
    date: { type: String, required: true }, time: { type: String, required: true }, // as received: org-local calendar date and clock time
    at: { type: Date, required: true },
    type: String, // in | out | break_in | break_out, or empty when the source does not say
    dedupKey: { type: String, required: true },
    status: { type: String, enum: EXTERNAL_PUNCH_STATUS, default: 'pending' },
    employee: { type: ObjectId, ref: 'Employee' },
    punch: { type: ObjectId, ref: 'AttendancePunch' },
    error: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, dedupKey: 1 }, { unique: true });
  s.index({ organizationId: 1, status: 1, externalEmployeeId: 1 });
  return s;
})());

// ---------- Phase 8: reports ----------
const REPORT_FORMATS = ['xlsx', 'csv', 'pdf'];
const REPORT_FREQUENCIES = ['daily', 'weekly', 'monthly'];
// A recurring report. The date range is relative ("period") so every run covers the right days; it runs with the creator's own access.
const ReportSchedule = mongoose.model('ReportSchedule', (() => {
  const s = new Schema({
    organizationId: org,
    name: { type: String, required: true, trim: true },
    reportId: { type: String, required: true },
    filters: { type: Schema.Types.Mixed, default: {} }, // validated at save; never holds a date range (see period)
    period: { type: String, required: true },
    format: { type: String, enum: REPORT_FORMATS, required: true },
    frequency: { type: String, enum: REPORT_FREQUENCIES, required: true },
    dayOfWeek: Number, dayOfMonth: Number, time: { type: String, default: '07:00' }, // org-local
    recipients: [String],
    active: { type: Boolean, default: true },
    createdBy: { type: ObjectId, ref: 'User' }, createdByName: String,
    nextRunAt: { type: Date, index: true }, lastRunAt: Date, lastStatus: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, name: 1 }, { unique: true });
  return s;
})());

const ReportRun = mongoose.model('ReportRun', (() => {
  const s = new Schema({
    organizationId: org,
    schedule: { type: ObjectId, ref: 'ReportSchedule', required: true, index: true },
    name: String, reportId: String, format: String,
    from: String, to: String, // the period the file covers
    status: { type: String, enum: ['delivered', 'generated', 'failed'], required: true },
    rows: Number, recipients: Number, error: String,
    file: { _id: false, key: String, name: String, mime: String, size: Number },
    at: { type: Date, default: Date.now },
  });
  s.index({ schedule: 1, at: -1 });
  return s;
})());

// ---------- Compensation: CTC components, PF / statutory configuration, minimum-wage rules ----------
// Nothing here carries a salary value, rate or formula: HR/Admin configures all of it per organization (see ctc.js for the engine).
const CTC_TYPES = ['earning', 'deduction', 'employer_contribution', 'benefit', 'reimbursement', 'employer_cost', 'informational'];
const CTC_CALC = ['fixed', 'percentage', 'formula', 'manual', 'statutory'];
const CTC_FREQ = ['monthly', 'quarterly', 'half_yearly', 'annual', 'one_time', 'manual'];
const CTC_CATEGORIES = ['fixed', 'variable', 'bonus', 'incentive'];
const CtcComponent = mongoose.model('CtcComponent', (() => {
  const s = new Schema({
    organizationId: org,
    name: { type: String, required: true, trim: true },
    code: { type: String, required: true },
    description: String,
    type: { type: String, enum: CTC_TYPES, required: true },
    category: { type: String, enum: [...CTC_CATEGORIES, ''], default: '' }, // optional tag for the variable-pay / bonus / incentive breakdown
    calculationType: { type: String, enum: CTC_CALC, required: true },
    amount: Number,                                  // fixed
    percentage: Number, percentOf: String,           // percentage: % of another component (code)
    formula: String,                                 // formula
    statutory: { _id: false, kind: { type: String, enum: ['pf', 'esi', 'pt', 'tds', 'lwf'] }, side: { type: String, enum: ['employee', 'employer'] } },
    frequency: { type: String, enum: CTC_FREQ, required: true },
    annualPeriods: Number,                           // overrides how many times a year the amount is paid (needed for "manual" frequency)
    includeInCtc: { type: Boolean, default: true },
    basicWage: { type: Boolean, default: false },    // counts as "basic" for the minimum-basic check
    effectiveFrom: { type: Date, required: true }, effectiveTo: Date,
    status: { type: String, enum: ['active', 'inactive'], default: 'inactive' },
    displayOrder: { type: Number, default: 0 },
    roundingRule: { type: String, enum: ['none', 'nearest', 'up', 'down'], default: 'nearest' },
    decimalPrecision: { type: Number, default: 2, min: 0, max: 6 },
    payrollBehavior: Schema.Types.Mixed,             // Phase 6: payroll treatment (applicability, proration, LOP, FnF, arrears); read by the payroll engine
    minValue: Number, maxValue: Number, minPercent: Number, maxPercent: Number, // percent limits are relative to percentOf
    createdBy: { type: ObjectId, ref: 'User' }, createdByName: String, updatedBy: { type: ObjectId, ref: 'User' }, updatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, code: 1 }, { unique: true });
  return s;
})());

// Statutory configuration. Only values and scope live here; the contribution rule itself is generic (rate x wage up to a ceiling, capped).
const PfConfig = mongoose.model('PfConfig', (() => {
  const s = new Schema({
    organizationId: org,
    name: { type: String, trim: true },
    employeeRate: { type: Number, required: true, min: 0 }, employerRate: { type: Number, required: true, min: 0 }, // percent
    wageCeiling: Number, maxContribution: Number,    // blank = no limit
    epsRate: Number, epsWageCeiling: Number,         // Phase 2: share of the employer contribution that goes to EPS (percent of wage) and the wage it is limited to; blank = no EPS split
    // Employer-paid charges on the PF challan, in addition to the contributions above (percent of the wage; blank = not charged)
    adminChargeRate: Number, adminChargeMin: Number, // EPF admin charges (A/c 2): on the PF wage, with a monthly minimum per establishment
    edliRate: Number, edliWageCeiling: Number,       // EDLI contribution (A/c 21): on the wage limited to this ceiling (blank = the EPS/PF ceiling)
    edliAdminRate: Number,                           // EDLI admin charges (A/c 22)
    version: { type: Number, default: 1 }, history: [{ _id: false, version: Number, at: Date, byName: String, snapshot: Schema.Types.Mixed }], // earlier versions, kept when a configuration is edited
    applicableComponents: [String],                  // component codes that make up the PF wage
    employeeCategory: { type: String, default: '' }, state: { type: String, default: '' }, // blank = applies to all
    effectiveFrom: { type: Date, required: true }, effectiveTo: Date,
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    createdByName: String, updatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, state: 1, effectiveFrom: -1 });
  return s;
})());

const WAGE_PERIODS = ['monthly', 'daily', 'hourly'];
const WAGE_ENFORCEMENT = ['warning', 'block', 'auto_adjust'];
const WageRule = mongoose.model('WageRule', (() => {
  const s = new Schema({
    organizationId: org,
    state: { type: String, default: '' }, zone: { type: String, default: '' },
    employmentCategory: { type: String, default: '' }, skillCategory: { type: String, default: '' }, jobCategory: { type: String, default: '' }, // blank = any
    minimumWage: { type: Number, required: true, min: 0 },
    wagePeriod: { type: String, enum: WAGE_PERIODS, default: 'monthly' },
    daysPerMonth: { type: Number, default: 26 }, hoursPerDay: { type: Number, default: 8 }, // to compare a monthly wage with a daily / hourly minimum
    minimumBasic: Number, minimumGross: Number,      // monthly
    applicableComponents: [String],                  // codes that count as "wage"; blank = all earnings
    effectiveFrom: { type: Date, required: true }, effectiveTo: Date,
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    enforcement: { type: String, enum: WAGE_ENFORCEMENT, default: 'warning' },
    source: String,                                  // e.g. "saralweb" for imported rules
    createdByName: String, updatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, state: 1, effectiveFrom: -1 });
  return s;
})());

// A salary structure assigned to one employee. The calculated result is frozen at assignment time (snapshot), so later changes to
// components, PF or wage rules never alter what was assigned. The current assignment is the latest one that has taken effect.
const CtcAssignment = mongoose.model('CtcAssignment', (() => {
  const s = new Schema({
    organizationId: org,
    employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String,
    effectiveFrom: { type: Date, required: true },
    inputs: { type: Schema.Types.Mixed, default: {} },   // per-employee amounts (fixed overrides, manual components)
    context: { type: Schema.Types.Mixed, default: {} },  // state, zone, categories used for PF / minimum-wage lookups
    snapshot: { type: Schema.Types.Mixed, required: true },
    assignedBy: { type: ObjectId, ref: 'User' }, assignedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, employeeId: 1, effectiveFrom: 1 }, { unique: true });
  return s;
})());

// ---------- Payroll (Phase 1) ----------
// Phase 3: Draft -> Processing -> Calculated -> Under Review -> Approved -> Finalized -> Locked, plus Failed (a processing run that did not complete) and Cancelled.
const RECON_STATUSES = ['not_started', 'pending', 'exceptions_review', 'reconciled']; // Phase 8: Calculated -> Reconciliation Pending -> Exceptions Review -> Reconciled, then the existing Approved / Finalized
const PAYROLL_STATUSES = ['draft', 'processing', 'calculated', 'under_review', 'approved', 'finalized', 'locked', 'failed', 'cancelled'];
const ACTIVE_PERIOD = ['draft', 'processing', 'calculated', 'under_review', 'approved', 'finalized', 'locked', 'failed']; // everything except cancelled
const CLOSED_PERIOD = ['finalized', 'locked']; // read-only until reopened
// Entered by the Super Admin. lop_override (Phase 3) replaces the period's loss-of-pay days; lop_adjustment adds to them.
const PAYROLL_INPUT_TYPES = ['bonus', 'incentive', 'variable_pay', 'reimbursement', 'other_earning', 'other_deduction', 'arrears', 'recovery', 'manual_adjustment', 'lop_adjustment', 'lop_override', 'statutory_adjustment'];
// Written by payroll from attendance, leave, joining / exit dates and salary revisions (Phase 3). Read-only; rebuilt on every calculation.
const SYSTEM_INPUT_TYPES = ['attendance', 'leave', 'lop', 'joiner', 'exit', 'salary_revision'];
const STATUTORY_TARGETS = ['pf', 'esi', 'pt', 'tds', 'lwf'];
const PROMETHOD = ['calendar_days', 'fixed_days', 'working_days'];
const PAYROLL_EXC = ['no_salary_structure', 'invalid_salary_structure', 'formula_error', 'missing_employee_info', 'missing_bank_info', 'minimum_wage', 'missing_attendance', 'missing_leave_info', 'invalid_input', 'negative_net_pay', 'duplicate_record', 'calculation_error', 'missing_punch',
  'missing_pan', 'invalid_tax_config', 'missing_tax_regime', 'missing_statutory_info', 'missing_pf_info', 'missing_esi_info', 'invalid_statutory_rule', 'missing_statutory_rule', 'tax_calculation_error', 'invalid_contribution',
  'duplicate_input', 'missing_effective_date', 'salary_revision_conflict', 'invalid_result']; // Phase 3
const NON_DISMISSIBLE = ['duplicate_record', 'invalid_result']; // can only be fixed, never dismissed

// How the organization wants a partial month divided. One document per organization; created on first use with these defaults.
const PayrollConfig = mongoose.model('PayrollConfig', new Schema({
  organizationId: { ...org, unique: true },
  prorationMethod: { type: String, enum: PROMETHOD, default: 'calendar_days' }, // days in the period | a fixed day count | working days of the period
  fixedDays: { type: Number, default: 30, min: 1, max: 31 },
  requireBankInfo: { type: Boolean, default: false },
  requireStatutoryInfo: { type: Boolean, default: false }, // missing UAN (PF) or ESI number is an error rather than ignored
  includedEmployeeTypes: [{ type: ObjectId, ref: 'Master' }], // empty = every employee type
  comparisonThresholdPct: { type: Number, default: 10, min: 0 }, comparisonMinAmount: { type: Number, default: 100, min: 0 }, // Phase 3: when a month-on-month change is significant
  requireReconciliation: { type: Boolean, default: false }, // Phase 8: approve / finalize only after the Control Center reconciliation is complete (always enforced once a period's reconciliation has been started)
  recoverBalanceOnExit: { type: Boolean, default: true }, // Phase 3: a leaver's last payroll recovers the open recovery balance, as far as net pay allows
  outputs: Schema.Types.Mixed, // Phase 4: { bank, accounting, statutory }: file columns, delimiters and account codes. Nothing here is hardcoded in the code
}, { timestamps: true }), 'payroll_config');

const PayrollPeriod = mongoose.model('PayrollPeriod', (() => {
  const s = new Schema({
    organizationId: org,
    payrollMonth: { type: String, required: true, match: /^\d{4}-\d{2}$/ }, financialYear: { type: String, required: true },
    startDate: { type: Date, required: true }, endDate: { type: Date, required: true }, cutoffDate: { type: Date, required: true }, paymentDate: { type: Date, required: true },
    attendanceCutoff: Date, leaveCutoff: Date, inputCutoff: Date, processingDate: Date, approvalDate: Date, // Phase 6 calendar: optional, a blank one falls back to cutoffDate
    status: { type: String, enum: PAYROLL_STATUSES, default: 'draft' },
    needsRecalc: { type: Boolean, default: false }, // a payroll input changed after the last calculation
    calcCount: { type: Number, default: 0 }, lastCalculatedAt: Date, lastCalculatedBy: ObjectId, lastCalculatedByName: String,
    summary: { type: Schema.Types.Mixed, default: {} }, // eligible / processed / errors and totals of the last calculation
    config: { type: Schema.Types.Mixed }, // the payroll configuration used by the last calculation
    reopened: [{ _id: false, at: Date, by: ObjectId, byName: String, reason: String, previousStatus: String, previousSummary: Schema.Types.Mixed, refinalizedAt: Date, finalSummary: Schema.Types.Mixed }],
    reopenActive: { type: Boolean, default: false }, // between a reopen and the next finalization: every change is also listed under the reopen
    reopenChanges: [{ _id: false, reopenNo: Number, at: Date, byName: String, action: String, detail: String, employeeCode: String, reason: String }],
    // Phase 8: reconciliation state, laid over the payroll status (it never replaces it). The runs and exceptions live in their own collections.
    reconciliation: { status: { type: String, enum: RECON_STATUSES, default: 'not_started' }, runNo: Number, calcCount: Number, runAt: Date, runByName: String, completedAt: Date, completedByName: String, overridden: { type: Boolean, default: false }, overrideReason: String,
      history: [{ _id: false, at: Date, byName: String, action: String, from: String, to: String, reason: String }] },
    lastError: String, // the last processing failure (status failed)
    statusHistory: [{ _id: false, from: String, to: String, at: Date, by: ObjectId, byName: String, reason: String }],
    createdBy: ObjectId, createdByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, status: 1 });
  s.index({ organizationId: 1, startDate: 1, endDate: 1 });
  s.index({ organizationId: 1, payrollMonth: 1 }, { unique: true, partialFilterExpression: { status: { $in: ACTIVE_PERIOD } } }); // one live period per month
  return s;
})(), 'payroll_periods');

const PayrollRecord = mongoose.model('PayrollRecord', (() => {
  const s = new Schema({
    organizationId: org,
    payrollPeriodId: { type: ObjectId, ref: 'PayrollPeriod', required: true },
    employeeId: { type: ObjectId, ref: 'Employee', required: true },
    employee: Schema.Types.Mixed,       // snapshot: code, name, department, designation, location, employment type, joining / exit dates
    status: { type: String, enum: ['calculated', 'with_exceptions', 'failed', 'skipped'], default: 'calculated' },
    structure: Schema.Types.Mixed,      // salary structure used: the assignments, their dates and the days each covered
    components: [Schema.Types.Mixed],   // component-wise values with their source
    proration: Schema.Types.Mixed, attendance: Schema.Types.Mixed, leave: Schema.Types.Mixed,
    lop: Schema.Types.Mixed,            // { days, amount, sources, details }
    earnings: Schema.Types.Mixed, deductions: Schema.Types.Mixed, employerContributions: Schema.Types.Mixed,
    inputs: [Schema.Types.Mixed],       // the payroll inputs applied
    arrears: { type: Number, default: 0 }, recoveries: { type: Number, default: 0 }, adjustments: { type: Number, default: 0 },
    grossEarnings: { type: Number, default: 0 }, totalDeductions: { type: Number, default: 0 }, totalEmployerContributions: { type: Number, default: 0 },
    netPay: { type: Number, default: 0 }, employerCost: { type: Number, default: 0 },
    statutoryWage: { type: Number, default: 0 }, taxableIncome: { type: Number, default: 0 }, // Phase 2: distinct from gross; the detail is in payroll_statutory_records
    statutory: Schema.Types.Mixed,      // compact statutory summary for lists and comparison
    calcVersion: { type: Number, default: 1 }, calculatedAt: Date, calculatedBy: ObjectId, calculatedByName: String,
    calcHistory: [{ _id: false, version: Number, at: Date, byName: String, reason: String, grossEarnings: Number, netPay: Number }], // the latest 25; every version is kept in payroll_calculation_history
    configRefs: Schema.Types.Mixed, roundingAdjustment: Number, // Phase 6: the configuration versions and rules this calculation used
    revision: Schema.Types.Mixed, joiner: Schema.Types.Mixed, leaver: Schema.Types.Mixed, // Phase 3: mid-period salary revision, joining and exit in this period
    arrearLines: [Schema.Types.Mixed], recoveryLines: [Schema.Types.Mixed],
    finalized: { type: Boolean, default: false }, finalizedAt: Date,
    searchText: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, payrollPeriodId: 1, employeeId: 1 }, { unique: true });
  s.index({ organizationId: 1, employeeId: 1 });
  s.index({ organizationId: 1, payrollPeriodId: 1 });
  s.index({ organizationId: 1, status: 1 });
  s.pre('save', function () { if (!this.isNew && this.finalized && !this.$locals.allowFinalized) throw Object.assign(new Error('A finalized payroll record is read-only'), { status: 423 }); });
  return s;
})(), 'payroll_records');

const PayrollInput = mongoose.model('PayrollInput', (() => {
  const s = new Schema({
    organizationId: org,
    payrollPeriodId: { type: ObjectId, ref: 'PayrollPeriod', required: true },
    employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String,
    type: { type: String, enum: [...PAYROLL_INPUT_TYPES, ...SYSTEM_INPUT_TYPES], required: true },
    source: { type: String, enum: ['manual', 'system'], default: 'manual' }, // system inputs are derived by payroll and never edited
    amount: { type: Number, required: true }, // rupees; days for lop_adjustment / lop_override and most system inputs; signed for manual_adjustment, lop_adjustment and statutory_adjustment
    useComponentAmount: { type: Boolean, default: false }, // amount comes from the CTC component's own configuration / formula at calculation time
    componentCode: String,            // Phase 3: the CTC component a bonus / incentive / variable pay / arrear is paid against
    target: { type: String, enum: STATUTORY_TARGETS }, // statutory_adjustment: which employee statutory deduction it adjusts
    effectiveDate: Date, remarks: String,
    reason: String, description: String,
    data: Schema.Types.Mixed,         // system inputs: the figures behind the value (days, dates, previous / new structure)
    voided: { type: Boolean, default: false }, voidedAt: Date, voidedByName: String, voidReason: String,
    history: [{ _id: false, at: Date, byName: String, amount: Number, remarks: String, reason: String, effectiveDate: Date }], // earlier values of an edited input
    origin: { type: String, enum: ['manual', 'import', 'adjustment', 'reversal'] }, // Phase 7: how the input got here; blank = entered on the Process Payroll screen
    batchId: ObjectId, adjustmentId: ObjectId, referenceId: String, // Phase 7: the import batch / adjustment it belongs to and the caller's supporting reference
    reversalOf: ObjectId, reversedBy: ObjectId, reversedAt: Date, // Phase 7: a reversal in a later period points back at the entry it cancels, and the entry points forward
    createdBy: ObjectId, createdByName: String, updatedBy: ObjectId, updatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, payrollPeriodId: 1, employeeId: 1 });
  s.index({ organizationId: 1, employeeId: 1 });
  s.index({ organizationId: 1, payrollPeriodId: 1, type: 1 });
  s.index({ organizationId: 1, payrollPeriodId: 1, source: 1 });
  s.index({ organizationId: 1, effectiveDate: 1 });
  s.index({ organizationId: 1, batchId: 1 });
  return s;
})(), 'payroll_inputs');

// ---------- Payroll Phase 7: bulk inputs, adjustments, corrections and reversals ----------
// A confirmed import batch writes ordinary payroll_inputs (the engine reads those and nothing else); the batch keeps the validated rows.
const PayrollImport = mongoose.model('PayrollImport', (() => {
  const s = new Schema({
    organizationId: org,
    fileName: String, source: { type: String, default: 'bulk_import' },
    status: { type: String, enum: ['previewed', 'confirming', 'confirmed', 'discarded'], default: 'previewed' },
    rows: [{ _id: false, row: Number, raw: Schema.Types.Mixed, status: String, messages: [String], warnings: [String], view: Schema.Types.Mixed, inputId: ObjectId }], // raw cells as uploaded; status / messages / display values from the last validation
    summary: Schema.Types.Mixed, // { total, valid, errors, duplicates, imported, skipped }
    createdBy: ObjectId, createdByName: String, confirmedBy: ObjectId, confirmedByName: String, confirmedAt: Date,
  }, { timestamps: true });
  s.index({ organizationId: 1, createdAt: -1 });
  return s;
})(), 'payroll_imports');

const PayrollAdjustment = mongoose.model('PayrollAdjustment', (() => {
  const s = new Schema({
    organizationId: org,
    employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String,
    payrollPeriodId: { type: ObjectId, ref: 'PayrollPeriod', required: true }, payrollMonth: { type: String, required: true }, // the open period that pays / recovers it
    correctsPeriodId: ObjectId, correctsMonth: String, // set when it corrects a finalized period: that payroll itself is never changed
    componentCode: { type: String, required: true },
    adjustmentType: { type: String, enum: ['addition', 'deduction'], required: true }, // direction on net pay; the treatment of the component comes from the component master
    amount: { type: Number, required: true }, effectiveDate: Date,
    reason: { type: String, required: true }, remarks: String, referenceId: String,
    inputId: ObjectId, // the payroll input that carries it into the engine
    status: { type: String, enum: ['active', 'reversed'], default: 'active' },
    reversedAt: Date, reversedByName: String, reverseReason: String, reversalInputId: ObjectId,
    createdBy: ObjectId, createdByName: String, updatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, payrollPeriodId: 1, employeeId: 1 });
  s.index({ organizationId: 1, employeeId: 1 });
  return s;
})(), 'payroll_adjustments');

// Append-only: every create / edit / removal / reversal of an input or adjustment, with the value before and after.
const PayrollInputHistory = mongoose.model('PayrollInputHistory', (() => {
  const s = new Schema({
    organizationId: org,
    inputId: ObjectId, adjustmentId: ObjectId, batchId: ObjectId,
    employeeId: ObjectId, employeeCode: String, payrollMonth: String,
    action: { type: String, enum: ['created', 'imported', 'edited', 'removed', 'reversed', 'reversal_created'], required: true },
    source: { type: String, enum: ['manual', 'import', 'adjustment', 'reversal'] },
    original: Schema.Types.Mixed, revised: Schema.Types.Mixed, reason: String,
    by: ObjectId, byName: String, at: { type: Date, default: Date.now },
  }, { timestamps: false });
  s.index({ organizationId: 1, inputId: 1, at: -1 });
  s.index({ organizationId: 1, adjustmentId: 1, at: -1 });
  s.index({ organizationId: 1, batchId: 1 });
  s.index({ organizationId: 1, payrollMonth: 1, at: -1 });
  return s;
})(), 'payroll_input_history');

const PayrollException = mongoose.model('PayrollException', (() => {
  const s = new Schema({
    organizationId: org,
    payrollPeriodId: { type: ObjectId, ref: 'PayrollPeriod', required: true },
    employeeId: { type: ObjectId, ref: 'Employee' }, employeeCode: String, employeeName: String,
    code: { type: String, enum: PAYROLL_EXC, required: true },
    severity: { type: String, enum: ['error', 'warning'], default: 'error' }, // errors must be waived (or fixed and recalculated) before finalization
    message: { type: String, required: true },
    // open -> resolved (fixed; the next calculation confirms it) | waived (dismissed, with a note); cleared = no longer raised by a later calculation
    status: { type: String, enum: ['open', 'resolved', 'waived', 'cleared'], default: 'open' },
    handledBy: ObjectId, handledByName: String, handledAt: Date, note: String,
    history: [{ _id: false, at: Date, action: String, byName: String, note: String }],
  }, { timestamps: true });
  s.index({ organizationId: 1, payrollPeriodId: 1, status: 1 });
  s.index({ organizationId: 1, employeeId: 1 });
  s.index({ organizationId: 1, status: 1 });
  return s;
})(), 'payroll_exceptions');

// ---------- Payroll Phase 2: statutory configuration, employee tax information, per-period statutory results ----------
const STATUTORY_TYPES = ['esi', 'pt', 'tds', 'lwf']; // PF configuration stays in PfConfig (CTC module) and is reused as is
const STAT_FREQ = ['monthly', 'quarterly', 'half_yearly', 'annual'];
// One document is one version of a rule. A rule that payroll has already used is changed by revising it (a new version effective from a date), never in place.
const StatutoryRule = mongoose.model('StatutoryRule', (() => {
  const s = new Schema({
    organizationId: org,
    ruleType: { type: String, enum: STATUTORY_TYPES, required: true },
    name: { type: String, trim: true },
    state: { type: String, default: '' }, employeeCategory: { type: String, default: '' }, // blank = applies to all
    applicableComponents: [String],                  // component codes that make up the statutory wage; blank = all earnings
    applicableInputs: [String],                      // payroll input types that also count (bonus, arrears, ...)
    eligibility: { _id: false, minWage: Number, maxWage: Number, genders: [String] }, // wage tests use the monthly wage of the applicable components
    exemption: { _id: false, wageBelow: Number, genders: [String], note: String },    // matching employees are exempt
    employeeRate: Number, employerRate: Number,      // percent of the statutory wage (ESI)
    wageCeiling: Number, maxContribution: Number,    // wage is limited to the ceiling; each contribution to the maximum
    employeeAmount: Number, employerAmount: Number,  // fixed amounts (LWF)
    roundingRule: { type: String, enum: ['none', 'nearest', 'up', 'down'], default: 'nearest' }, decimalPrecision: { type: Number, default: 0, min: 0, max: 4 },
    frequency: { type: String, enum: STAT_FREQ, default: 'monthly' }, deductionMonths: [Number], // calendar months (1-12) in which a non-monthly amount is deducted
    slabs: [{ _id: false, from: { type: Number, default: 0 }, to: Number, amount: Number, monthOverrides: [{ _id: false, month: Number, amount: Number }] }], // PT
    financialYear: String, regime: String, regimeName: String, // TDS: one rule per financial year and tax regime
    standardDeduction: Number, rebateLimit: Number, rebateAmount: Number, cessRate: Number,
    taxSlabs: [{ _id: false, from: { type: Number, default: 0 }, to: Number, rate: Number }],
    surcharge: [{ _id: false, from: { type: Number, default: 0 }, to: Number, rate: Number }],
    allowDeclarations: { type: Boolean, default: false },
    deductionSections: [{ _id: false, code: String, name: String, limit: Number }],
    effectiveFrom: { type: Date, required: true }, effectiveTo: Date,
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    version: { type: Number, default: 1 }, supersedes: ObjectId, rootId: ObjectId, // versions of one rule share a rootId
    history: [{ _id: false, version: Number, at: Date, byName: String, action: String, reason: String, snapshot: Schema.Types.Mixed }],
    createdBy: ObjectId, createdByName: String, updatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, ruleType: 1, state: 1, effectiveFrom: -1 });
  s.index({ organizationId: 1, ruleType: 1, status: 1, effectiveFrom: 1, effectiveTo: 1 });
  s.index({ organizationId: 1, ruleType: 1, financialYear: 1, regime: 1 });
  return s;
})(), 'statutory_rules');

const EmployeeTaxDetail = mongoose.model('EmployeeTaxDetail', (() => {
  const s = new Schema({
    organizationId: org,
    employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String,
    financialYear: { type: String, required: true },
    regime: String,                                   // must be a regime configured for the financial year
    panStatus: { type: String, enum: ['', 'applied_for', 'not_available'], default: '' }, // "on file" is read from the encrypted PAN itself, never stored here
    previousEmployment: { _id: false, income: { type: Number, default: 0 }, tds: { type: Number, default: 0 }, employer: String },
    otherIncome: { type: Number, default: 0 },
    taxDeductedElsewhere: { type: Number, default: 0 }, // tax already deducted before this system took over
    declarations: [{ section: String, description: String, amount: Number, status: { type: String, enum: ['declared', 'accepted', 'rejected'], default: 'declared' } }],
    documents: [{ title: String, docType: String, reference: String, note: String, addedByName: String, addedAt: Date }], // references only; files live in Employee Documents
    adjustments: [{ kind: { type: String, enum: ['income', 'tax'] }, amount: Number, reason: String, byName: String, at: Date }], // income adds to taxable income; tax adds to the estimated tax
    effectiveFrom: Date, effectiveTo: Date,
    updatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, employeeId: 1, financialYear: 1 }, { unique: true });
  s.index({ organizationId: 1, financialYear: 1 });
  return s;
})(), 'employee_tax_details');

const PayrollStatutoryRecord = mongoose.model('PayrollStatutoryRecord', (() => {
  const s = new Schema({
    organizationId: org,
    payrollPeriodId: { type: ObjectId, ref: 'PayrollPeriod', required: true },
    employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String,
    payrollMonth: String, financialYear: String, state: String,
    wages: Schema.Types.Mixed,       // gross, statutory wage per scheme, taxable income of the period
    pf: Schema.Types.Mixed, esi: Schema.Types.Mixed, pt: Schema.Types.Mixed, lwf: Schema.Types.Mixed, tds: Schema.Types.Mixed, minimumWage: Schema.Types.Mixed,
    adjustments: [Schema.Types.Mixed],
    employee: Schema.Types.Mixed, employer: Schema.Types.Mixed, // totals
    rules: [Schema.Types.Mixed],     // the rule versions applied (frozen with the record, so later rule changes never alter this payroll)
    order: [String],                 // the order the calculation ran in
    calcVersion: { type: Number, default: 1 }, calculatedAt: Date,
    finalized: { type: Boolean, default: false },
  }, { timestamps: true });
  s.index({ organizationId: 1, payrollPeriodId: 1, employeeId: 1 }, { unique: true }); // one statutory record per employee per payroll period
  s.index({ organizationId: 1, employeeId: 1, financialYear: 1 });
  s.index({ organizationId: 1, payrollPeriodId: 1 });
  return s;
})(), 'payroll_statutory_records');

// ---------- Payroll Phase 3: arrears, recoveries, calculation history ----------
const ARREAR_TYPES = ['salary', 'allowance', 'bonus', 'incentive', 'other'];
const ARREAR_STATUS = ['pending', 'included', 'paid', 'cancelled']; // included: in the period's current calculation; paid: the period was finalized
const PayrollArrear = mongoose.model('PayrollArrear', (() => {
  const s = new Schema({
    organizationId: org,
    employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String,
    payrollPeriodId: { type: ObjectId, ref: 'PayrollPeriod', required: true }, payrollMonth: String, // the period that pays it
    arrearType: { type: String, enum: ARREAR_TYPES, required: true },
    componentCode: String,             // the CTC component it belongs to (statutory wages follow the component); blank = counts as the "arrears" payroll input
    components: [{ _id: false, code: String, name: String, amount: Number }], // a calculated salary arrear, component-wise
    amount: { type: Number, required: true },
    effectiveFrom: { type: String, match: /^\d{4}-\d{2}$/ }, effectiveTo: { type: String, match: /^\d{4}-\d{2}$/ }, // the months it relates to
    reason: String, remarks: String,
    source: { type: String, enum: ['manual', 'system'], default: 'manual' }, sourcePeriodId: ObjectId, // system: calculated from a salary revision against a finalized period
    status: { type: String, enum: ARREAR_STATUS, default: 'pending' },
    history: [{ _id: false, at: Date, byName: String, action: String, amount: Number, reason: String }],
    createdBy: ObjectId, createdByName: String, updatedBy: ObjectId, updatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, payrollPeriodId: 1, employeeId: 1 });
  s.index({ organizationId: 1, employeeId: 1 });
  s.index({ organizationId: 1, status: 1 });
  return s;
})(), 'payroll_arrears');

const RECOVERY_TYPES = ['advance', 'loan', 'excess_payment', 'other_recovery', 'other_deduction'];
const PayrollRecovery = mongoose.model('PayrollRecovery', (() => {
  const s = new Schema({
    organizationId: org,
    employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String,
    recoveryType: { type: String, enum: RECOVERY_TYPES, required: true },
    mode: { type: String, enum: ['one_time', 'recurring'], required: true },
    startMonth: { type: String, required: true, match: /^\d{4}-\d{2}$/ }, endMonth: { type: String, match: /^\d{4}-\d{2}$/ }, // blank end = until the total is recovered
    installmentAmount: { type: Number, required: true, min: 0 }, totalAmount: Number, // total blank (recurring only) = a standing deduction until the end month
    applied: [{ _id: false, payrollPeriodId: ObjectId, payrollMonth: String, amount: Number, finalized: { type: Boolean, default: false }, note: String }], // one entry per payroll that deducted it
    reason: String, remarks: String,
    status: { type: String, enum: ['active', 'on_hold', 'completed', 'cancelled'], default: 'active' },
    history: [{ _id: false, at: Date, byName: String, action: String, reason: String }],
    createdBy: ObjectId, createdByName: String, updatedBy: ObjectId, updatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, employeeId: 1, status: 1 });
  s.index({ organizationId: 1, status: 1, startMonth: 1 });
  s.index({ organizationId: 1, 'applied.payrollPeriodId': 1 });
  return s;
})(), 'payroll_recoveries');

// Every calculation of every employee, in full: recalculation replaces the live record but never this.
const PayrollCalculationHistory = mongoose.model('PayrollCalculationHistory', (() => {
  const s = new Schema({
    organizationId: org,
    payrollPeriodId: { type: ObjectId, ref: 'PayrollPeriod', required: true }, payrollMonth: String,
    employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String,
    calcVersion: Number, calculatedAt: Date, calculatedByName: String, reason: String, status: String,
    grossEarnings: Number, totalDeductions: Number, netPay: Number, employerCost: Number,
    snapshot: Schema.Types.Mixed,
  }, { timestamps: true });
  s.index({ organizationId: 1, payrollPeriodId: 1, employeeId: 1, calcVersion: -1 });
  s.index({ organizationId: 1, employeeId: 1 });
  return s;
})(), 'payroll_calculation_history');

// ---------- Payroll Phase 4: output history (metadata only) and bank disbursement tracking ----------
// payroll_output_history records what was generated, with which parameters and how many rows. It never stores the file, its rows or its amounts.
const PayrollOutput = mongoose.model('PayrollOutput', (() => {
  const s = new Schema({
    organizationId: org,
    periodIds: [{ type: ObjectId, ref: 'PayrollPeriod' }], // one or more periods (a financial-year report covers several)
    financialYear: String,
    kind: { type: String, enum: ['report', 'statutory_export', 'bank_file', 'accounting_export', 'reconciliation'], required: true },
    key: { type: String, required: true }, label: String,
    parameters: Schema.Types.Mixed,
    rowCount: { type: Number, default: 0 }, fingerprint: String, // sha256 of the generated rows, so a regenerated file can be compared
    status: { type: String, enum: ['current', 'outdated'], default: 'current' },
    generatedAt: { type: Date, default: Date.now }, generatedBy: ObjectId, generatedByName: String,
    outdatedAt: Date, outdatedReason: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, periodIds: 1, generatedAt: -1 });
  s.index({ organizationId: 1, status: 1 });
  s.index({ organizationId: 1, financialYear: 1, kind: 1 });
  return s;
})(), 'payroll_output_history');

const BANK_STATUSES = ['ready', 'file_generated', 'submitted', 'processing', 'paid', 'failed', 'cancelled'];
const BankDisbursement = mongoose.model('BankDisbursement', (() => {
  const s = new Schema({
    organizationId: org,
    payrollPeriodId: { type: ObjectId, ref: 'PayrollPeriod', required: true },
    payrollMonth: String, financialYear: String,
    status: { type: String, enum: BANK_STATUSES, default: 'ready' },
    outdated: { type: Boolean, default: false }, // the payroll was reopened after the bank file was made: regenerate it before submitting
    employeeCount: Number, totalAmount: Number, // totals only; the bank file itself is never stored
    fileFormat: String, fileGeneratedAt: Date, fileGeneratedByName: String,
    paymentDate: Date, paymentReference: String, bankFileReference: String, remarks: String,
    history: [{ _id: false, from: String, to: String, at: Date, byName: String, note: String }],
  }, { timestamps: true });
  s.index({ organizationId: 1, payrollPeriodId: 1 }, { unique: true }); // one disbursement per payroll period
  s.index({ organizationId: 1, status: 1 });
  s.index({ organizationId: 1, financialYear: 1 });
  return s;
})(), 'bank_disbursements');


// ---------- Payroll Phase 5: full and final settlement ----------
// Nothing here stores a generated statement: the FnF statement PDF is built per request. Every collection carries organizationId.
const FNF_STATUSES = ['draft', 'under_calculation', 'under_review', 'approved', 'settled', 'cancelled'];
const FNF_LIVE = ['draft', 'under_calculation', 'under_review', 'approved', 'settled']; // everything except cancelled
const FNF_PAYMENT = ['pending', 'ready_for_payment', 'payment_initiated', 'paid', 'failed', 'cancelled'];
const FnfConfig = mongoose.model('FnfConfig', new Schema({
  organizationId: { ...org, unique: true },
  noticePeriodDays: { type: Number, default: 30, min: 0, max: 365 }, // used when a case does not set its own notice period
  noticeRules: { type: Schema.Types.Mixed, default: { resignation: 'recovery', termination: 'payout', retirement: 'none' } }, // exit type -> recovery | payout | none
  noticeBasisCodes: [String], // CTC component codes the daily notice rate is built from; empty = every monthly earning
  leaveEncashment: [{ _id: false, leaveTypeId: { type: ObjectId, ref: 'LeaveType' }, enabled: { type: Boolean, default: true }, maxDays: Number, minBalance: { type: Number, default: 0 }, minServiceMonths: { type: Number, default: 0 },
    exitTypes: [String], basisCodes: [String], divisor: Number, rounding: { mode: { type: String, enum: ['nearest', 'up', 'down', 'none'], default: 'nearest' }, to: { type: Number, default: 1 } }, effectiveFrom: Date, effectiveTo: Date }],
  employeeAccess: { type: Boolean, default: false }, // employees may see their own settled FnF
  updatedByName: String,
}, { timestamps: true }), 'fnf_config');

const FnfCase = mongoose.model('FnfCase', (() => {
  const s = new Schema({
    organizationId: org,
    employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String,
    separationId: { type: ObjectId, ref: 'Separation' },
    exit: Schema.Types.Mixed, // snapshot: name, department, designation, joining, type, reason, notice period / served / shortfall, exit status
    resignationDate: Date, lastWorkingDate: Date, calculationDate: Date, settlementDate: Date, // settlementDate is set when the settlement is approved
    noticePeriodDays: Number,
    status: { type: String, enum: FNF_STATUSES, default: 'draft' }, remarks: String,
    calcVersion: { type: Number, default: 0 }, currentCalculationId: ObjectId,
    gross: { type: Number, default: 0 }, netPayable: { type: Number, default: 0 }, // from the current calculation, for lists and history
    blockingExceptions: { type: Number, default: 0 }, openWarnings: { type: Number, default: 0 },
    approvedBy: ObjectId, approvedByName: String, approvedAt: Date, finalizedAt: Date, finalizedByName: String,
    rejectedReason: String, cancelledReason: String,
    reopened: [{ _id: false, at: Date, by: ObjectId, byName: String, reason: String, previousStatus: String, previousNet: Number }],
    ledgerPosted: [{ _id: false, leaveTypeId: ObjectId, year: Number, days: Number }], // leave encashment posted to the leave ledger when the settlement is finalized
    recoveriesApplied: [{ _id: false, recoveryId: ObjectId, amount: Number }],
    paymentStatus: { type: String, enum: FNF_PAYMENT, default: 'pending' },
    statusHistory: [{ _id: false, from: String, to: String, at: Date, byName: String, reason: String }],
    createdBy: ObjectId, createdByName: String, updatedBy: ObjectId, updatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, employeeId: 1 }, { name: 'fnf_one_live_case', unique: true, partialFilterExpression: { status: { $in: FNF_LIVE } } }); // one live case per employee
  s.index({ organizationId: 1, employeeId: 1 });
  s.index({ organizationId: 1, status: 1 });
  s.index({ organizationId: 1, lastWorkingDate: 1 });
  s.index({ organizationId: 1, settlementDate: 1 });
  return s;
})(), 'fnf_cases');

// One document per calculation, in full. A new calculation (or a reopening) marks the earlier ones outdated; none is ever overwritten or deleted.
const FnfCalculation = mongoose.model('FnfCalculation', (() => {
  const s = new Schema({
    organizationId: org,
    caseId: { type: ObjectId, ref: 'FnfCase', required: true }, employeeId: { type: ObjectId, ref: 'Employee', required: true },
    version: { type: Number, required: true }, status: { type: String, enum: ['current', 'outdated'], default: 'current' }, outdatedAt: Date, outdatedReason: String,
    reason: String, lastWorkingDate: Date,
    breakdown: Schema.Types.Mixed, reconciliation: Schema.Types.Mixed, totals: Schema.Types.Mixed,
    createdBy: ObjectId, createdByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, caseId: 1, version: -1 });
  s.index({ organizationId: 1, employeeId: 1 });
  s.index({ organizationId: 1, status: 1 });
  return s;
})(), 'fnf_calculations');

// Reviewer decisions and manual adjustments. They survive recalculation; voiding one keeps it with who did it and why.
const FNF_ADJ_KINDS = ['leave_encashment', 'notice', 'recovery', 'pending_item', 'earning', 'deduction'];
const FnfAdjustment = mongoose.model('FnfAdjustment', (() => {
  const s = new Schema({
    organizationId: org,
    caseId: { type: ObjectId, ref: 'FnfCase', required: true }, employeeId: { type: ObjectId, ref: 'Employee', required: true },
    kind: { type: String, enum: FNF_ADJ_KINDS, required: true },
    key: String, // what it applies to: a leave type id, a recovery id, a pending item key; blank for notice and free-form lines
    mode: { type: String, enum: ['override', 'waive', 'include', 'exclude', 'add'], required: true },
    amount: Number, days: Number, label: String, reason: { type: String, required: true },
    status: { type: String, enum: ['active', 'voided'], default: 'active' }, voidedAt: Date, voidedByName: String, voidReason: String,
    createdBy: ObjectId, createdByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, caseId: 1, status: 1 });
  s.index({ organizationId: 1, employeeId: 1 });
  return s;
})(), 'fnf_adjustments');

// Recovery lines of each calculation (the amounts of a finalized settlement are posted to payroll_recoveries when it is finalized).
const FnfRecovery = mongoose.model('FnfRecovery', new Schema({
  organizationId: org,
  caseId: { type: ObjectId, ref: 'FnfCase', required: true }, calculationVersion: Number, employeeId: { type: ObjectId, ref: 'Employee', required: true },
  recoveryId: { type: ObjectId, ref: 'PayrollRecovery' }, recoveryType: String, source: String,
  originalAmount: Number, alreadyRecovered: Number, outstanding: Number, recoveredInFnf: Number, remaining: Number, reason: String,
}, { timestamps: true }).index({ organizationId: 1, caseId: 1, calculationVersion: -1 }).index({ organizationId: 1, employeeId: 1 }), 'fnf_recoveries');

const FnfException = mongoose.model('FnfException', new Schema({
  organizationId: org,
  caseId: { type: ObjectId, ref: 'FnfCase', required: true }, employeeId: { type: ObjectId, ref: 'Employee', required: true }, calculationVersion: Number,
  code: { type: String, required: true }, severity: { type: String, enum: ['error', 'warning'], default: 'error' }, message: String,
  status: { type: String, enum: ['open', 'cleared'], default: 'open' }, clearedAt: Date,
}, { timestamps: true }).index({ organizationId: 1, caseId: 1, status: 1 }).index({ organizationId: 1, employeeId: 1 }), 'fnf_exceptions');

const FnfPaymentRecord = mongoose.model('FnfPaymentRecord', new Schema({
  organizationId: org,
  caseId: { type: ObjectId, ref: 'FnfCase', required: true }, employeeId: { type: ObjectId, ref: 'Employee', required: true },
  status: { type: String, enum: FNF_PAYMENT, required: true }, previousStatus: String, amount: Number,
  paymentDate: Date, paymentReference: String, paymentMethod: String, remarks: String, byName: String,
}, { timestamps: true }).index({ organizationId: 1, caseId: 1, createdAt: -1 }).index({ organizationId: 1, status: 1 }), 'fnf_payment_records');

// Append-only log of what happened to a settlement and what it amounted to at the time.
const FnfCalculationHistory = mongoose.model('FnfCalculationHistory', new Schema({
  organizationId: org,
  caseId: { type: ObjectId, ref: 'FnfCase', required: true }, employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String,
  action: { type: String, required: true }, version: Number, status: String, reason: String, gross: Number, netPayable: Number, byName: String, at: { type: Date, default: Date.now },
}).index({ organizationId: 1, caseId: 1, at: -1 }).index({ organizationId: 1, employeeId: 1 }), 'fnf_calculation_history');

// ---------- Payroll Phase 6: Payroll Configuration & Rules Center ----------
// One document per version of one configuration type. At any date the applicable version is the active one with the latest effectiveFrom on or before it;
// activating a version closes the previous one the day before. Nothing is overwritten, so historical payroll can name the version it used.
const PAYROLL_CONFIG_TYPES = ['frequency', 'cutoffs', 'proration', 'rounding', 'lock'];
const PayrollConfiguration = mongoose.model('PayrollConfiguration', (() => {
  const s = new Schema({
    organizationId: org,
    configurationType: { type: String, enum: PAYROLL_CONFIG_TYPES, required: true },
    version: { type: Number, required: true },
    data: { type: Schema.Types.Mixed, required: true },
    effectiveFrom: { type: Date, required: true }, effectiveTo: Date,
    status: { type: String, enum: ['draft', 'active', 'superseded', 'inactive'], default: 'draft' },
    reason: String, restoredFrom: Number,
    createdBy: ObjectId, createdByName: String, activatedAt: Date, activatedByName: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, configurationType: 1, version: 1 }, { unique: true });
  s.index({ organizationId: 1, configurationType: 1, status: 1, effectiveFrom: 1, effectiveTo: 1 });
  return s;
})(), 'payroll_configurations');
// Append-only change log for every payroll configuration (the versioned types, component behaviour, and the existing payroll settings).
const PayrollRuleVersion = mongoose.model('PayrollRuleVersion', new Schema({
  organizationId: org,
  configurationType: { type: String, required: true }, configurationId: String,
  action: { type: String, required: true }, previousValue: Schema.Types.Mixed, newValue: Schema.Types.Mixed,
  effectiveFrom: Date, status: String, reason: String, version: Number,
  changedBy: ObjectId, changedByName: String, changedAt: { type: Date, default: Date.now },
}).index({ organizationId: 1, configurationType: 1, changedAt: -1 }).index({ organizationId: 1, configurationId: 1 }), 'payroll_rule_versions');

// ---------- Payroll Phase 8: Payroll Control & Reconciliation Center ----------
// One document per reconciliation run: what was checked and the totals at that moment. Append-only, so an earlier run is never rewritten.
const PayrollReconRun = mongoose.model('PayrollReconRun', (() => {
  const s = new Schema({
    organizationId: org,
    payrollPeriodId: { type: ObjectId, ref: 'PayrollPeriod', required: true }, payrollMonth: String,
    runNo: { type: Number, required: true }, calcCount: Number, calculatedAt: Date, // the calculation it checked
    eligible: Number, processed: Number, pending: Number,
    totals: Schema.Types.Mixed, checks: [Schema.Types.Mixed], found: Number,
    by: ObjectId, byName: String, at: { type: Date, default: Date.now },
  }, { timestamps: false });
  s.index({ organizationId: 1, payrollPeriodId: 1, runNo: -1 }, { unique: true });
  return s;
})(), 'payroll_reconciliation_runs');
// Findings of the reconciliation. A finding that is found again keeps its record and history; one that is no longer found is cleared, never deleted.
const PayrollReconException = mongoose.model('PayrollReconException', (() => {
  const s = new Schema({
    organizationId: org,
    payrollPeriodId: { type: ObjectId, ref: 'PayrollPeriod', required: true }, payrollMonth: String,
    employeeId: { type: ObjectId, ref: 'Employee' }, employeeCode: String, employeeName: String, // blank = a finding about the payroll as a whole
    key: { type: String, required: true }, type: { type: String, required: true }, check: String, category: String,
    severity: { type: String, enum: ['critical', 'error', 'warning', 'info'], default: 'error' }, // critical and error block reconciliation until handled or overridden
    message: { type: String, required: true }, impact: Number, related: Schema.Types.Mixed, // the source record it points to: { type, id, label }
    status: { type: String, enum: ['open', 'investigating', 'resolved', 'dismissed', 'cleared'], default: 'open' },
    overridden: { type: Boolean, default: false }, note: String, handledBy: ObjectId, handledByName: String, handledAt: Date, firstRunNo: Number, lastRunNo: Number,
    history: [{ _id: false, at: Date, action: String, byName: String, note: String }],
  }, { timestamps: true });
  s.index({ organizationId: 1, payrollPeriodId: 1, key: 1 }, { unique: true });
  s.index({ organizationId: 1, payrollPeriodId: 1, status: 1 });
  return s;
})(), 'payroll_reconciliation_exceptions');

// ---------- Payroll Phase 10: year-end payroll and tax closure ----------
// One closure per organization and financial year. Review -> Reconciliation -> Exception Resolution -> Final Approval -> Year-End Closed.
// Nothing here is ever written back to a payroll period, payroll record or statutory record: the year-end only reads them and keeps its own results.
const YE_STAGES = ['review', 'reconciliation', 'exception_resolution', 'final_approval', 'closed'];
const YearEndClosure = mongoose.model('YearEndClosure', (() => {
  const s = new Schema({
    organizationId: org,
    financialYear: { type: String, required: true },
    stage: { type: String, enum: YE_STAGES, default: 'review' },
    runNo: { type: Number, default: 0 }, runAt: Date, runByName: String, fingerprint: String, // the source data the last reconciliation saw
    configRefs: Schema.Types.Mixed,   // tax rule versions and payroll periods the reconciliation used
    totals: Schema.Types.Mixed,       // totals of the last reconciliation
    approvedAt: Date, approvedByName: String, closedAt: Date, closedByName: String,
    reopenCount: { type: Number, default: 0 },
    history: [{ _id: false, at: Date, byName: String, action: String, from: String, to: String, reason: String }],
  }, { timestamps: true });
  s.index({ organizationId: 1, financialYear: 1 }, { unique: true });
  return s;
})(), 'year_end_closures');
// The employee-wise annual tax summary. PAN is never stored: only whether one is on file.
const YearEndTaxRecord = mongoose.model('YearEndTaxRecord', (() => {
  const s = new Schema({
    organizationId: org,
    financialYear: { type: String, required: true },
    employeeId: { type: ObjectId, ref: 'Employee', required: true }, employeeCode: String, employeeName: String,
    regime: String, panOnFile: Boolean, panStatus: String,
    annualEarnings: Number, taxableIncome: Number, annualTaxableIncome: Number, annualTax: Number, tdsDeducted: Number, previousEmployerIncome: Number, previousEmployerTds: Number,
    otherIncome: Number, taxDeductedElsewhere: Number, declarations: Number, standardDeduction: Number,
    difference: Number,               // annual tax - tax deducted: positive = shortfall (tax still due), negative = excess deducted
    adjustmentsTotal: Number, balance: Number, // approved adjustments applied to the difference; balance 0 = settled
    status: { type: String, enum: ['reconciled', 'shortfall', 'excess', 'incomplete'], default: 'incomplete' },
    problems: [String],               // missing / inconsistent data found for this employee
    adjustments: [{ _id: false, kind: { type: String, enum: ['recovery', 'refund', 'write_off'] }, amount: Number, reason: String, byName: String, at: Date }],
    refs: Schema.Types.Mixed,         // the tax rule version and the payroll periods / statutory records this came from
    runNo: Number,
  }, { timestamps: true });
  s.index({ organizationId: 1, financialYear: 1, employeeId: 1 }, { unique: true });
  s.index({ organizationId: 1, financialYear: 1, status: 1 });
  return s;
})(), 'year_end_tax_records');

// ---------- Tenant-Level Module Entitlements (Master Admin Console) ----------
const MODULE_KEYS = ['attendance', 'leave', 'payroll', 'recruitment', 'onboarding'];
const ModuleEntitlement = mongoose.model('ModuleEntitlement', (() => {
  const s = new Schema({
    organizationId: org,
    moduleKey: { type: String, enum: MODULE_KEYS, required: true },
    isEnabled: { type: Boolean, default: true, required: true },
    updatedBy: { type: ObjectId, ref: 'PlatformAdmin' },
    updatedByName: String,
    updatedByEmail: String,
    disabledAt: Date,
    reason: String,
  }, { timestamps: true });
  s.index({ organizationId: 1, moduleKey: 1 }, { unique: true });
  return s;
})(), 'module_entitlements');

const ModuleEntitlementHistory = mongoose.model('ModuleEntitlementHistory', (() => {
  const s = new Schema({
    organizationId: org,
    moduleKey: { type: String, enum: MODULE_KEYS, required: true },
    previousStatus: { type: Boolean, required: true },
    newStatus: { type: Boolean, required: true },
    changedBy: { type: ObjectId, ref: 'PlatformAdmin' },
    changedByName: String,
    changedByEmail: String,
    reason: String,
    at: { type: Date, default: Date.now, index: true },
  });
  s.index({ organizationId: 1, at: -1 });
  s.index({ organizationId: 1, moduleKey: 1, at: -1 });
  return s;
})(), 'module_entitlement_history');

module.exports = { MODULE_KEYS, ModuleEntitlement, ModuleEntitlementHistory, YearEndClosure, YearEndTaxRecord, YE_STAGES, PayrollReconRun, PayrollReconException, RECON_STATUSES, PayrollImport, PayrollAdjustment, PayrollInputHistory, PayrollConfiguration, PayrollRuleVersion, PAYROLL_CONFIG_TYPES, FnfConfig, FnfCase, FnfCalculation, FnfAdjustment, FnfRecovery, FnfException, FnfPaymentRecord, FnfCalculationHistory, FNF_STATUSES, FNF_LIVE, FNF_PAYMENT, FNF_ADJ_KINDS, PayrollOutput, BankDisbursement, BANK_STATUSES, PayrollArrear, PayrollRecovery, PayrollCalculationHistory, ARREAR_TYPES, ARREAR_STATUS, RECOVERY_TYPES, CLOSED_PERIOD, SYSTEM_INPUT_TYPES, NON_DISMISSIBLE, StatutoryRule, EmployeeTaxDetail, PayrollStatutoryRecord, STATUTORY_TYPES, STAT_FREQ, STATUTORY_TARGETS, PayrollConfig, PayrollPeriod, PayrollRecord, PayrollInput, PayrollException, PAYROLL_STATUSES, ACTIVE_PERIOD, PAYROLL_INPUT_TYPES, PROMETHOD, PAYROLL_EXC, CtcAssignment, CtcComponent, PfConfig, WageRule, CTC_TYPES, CTC_CALC, CTC_FREQ, CTC_CATEGORIES, WAGE_PERIODS, WAGE_ENFORCEMENT, Separation, SEP_TYPES, CLEARANCE, PlatformAdmin, PlatformSession, PlatformAuditLog, ReportSchedule, ReportRun, REPORT_FORMATS, REPORT_FREQUENCIES, AttendanceIntegration, IntegrationSync, EmployeeMapping, ExternalPunch, INTEGRATION_TYPES, INTEGRATION_HEALTH, LeavePolicy, LeaveRequest, LeaveBalance, LeaveTransaction, LEAVE_STATUSES, TXN_TYPES, SHIFT_TYPES, Shift, ShiftRotation, ShiftAssignment, ShiftChange, AttendanceLock, AttendanceChange, SOURCES, ATT_STATUSES, REG_TYPES, Attendance, AttendancePunch, Regularization, Organization, Counter, User, Session, Master, KINDS, HolidayCalendar, AttendanceCode, AttendanceConfig, LeaveType, ApprovalWorkflow, LeaveRecord, AttendanceRecord, Employee, EmployeeDocument, FORMER, PreviousEmployment, AuditLog, Notification };
