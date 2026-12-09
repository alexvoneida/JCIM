import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { posix } from 'node:path'
import { scheduleIssues, scheduleSettings } from '../shared/scheduling'
import { rememberIndustries } from '../shared/industries'
import { latestInterviews } from '../shared/feedback'
import { Student } from '../shared/student'
import { canFillRole, employerRoles, formatRoles, parseRoles, sameRole } from '../shared/roles'
import { InterviewResult } from '../shared/interviewResult'
import { emptyWorkspace, type Workspace, type SheetError } from '../shared/workspace'

export class WorkbookIssue extends Error {
  constructor(public issue: SheetError) {
    super(issue.detail)
  }
}

function fail(detail: string, fix: string): never {
  throw new WorkbookIssue({ title: 'The sheet could not be imported', detail, fix })
}

function text(sheet: ExcelJS.Worksheet, row: number, column: number): string {
  const cell = sheet.getCell(row, column)
  if (
    cell.type === ExcelJS.ValueType.Error ||
    (typeof cell.result === 'object' && cell.result !== null && 'error' in cell.result) ||
    (cell.type === ExcelJS.ValueType.Formula && cell.result === undefined)
  ) {
    fail(
      `“${sheet.name}”, cell ${cell.address}, contains an Excel error or a formula without a saved result.`,
      'Fix the formula in Excel, recalculate, save the workbook, and import it again.'
    )
  }
  return cell.text.trim()
}

function number(
  sheet: ExcelJS.Worksheet,
  row: number,
  column: number,
  label: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER
): number {
  const value = text(sheet, row, column)
  const numeric = Number(value)
  if (!value || !Number.isSafeInteger(numeric) || numeric < min || numeric > max) {
    fail(
      `“${sheet.name}”, cell ${sheet.getCell(row, column).address}: ${label} is “${value || '(blank)'}”.`,
      max === Number.MAX_SAFE_INTEGER
        ? `Enter a whole number of ${min} or more for ${label}.`
        : `Enter a whole number from ${min} to ${max} for ${label}.`
    )
  }
  return numeric
}

function bool(
  sheet: ExcelJS.Worksheet,
  row: number,
  column: number,
  warnings?: string[]
): boolean | undefined {
  const value = text(sheet, row, column).toLowerCase()
  if (!value || value === 'maybe' || value === 'unknown') return undefined
  if (['yes', 'true'].includes(value)) return true
  if (['no', 'false'].includes(value)) return false
  if (warnings) {
    warnings.push(
      `“${sheet.name}”, cell ${sheet.getCell(row, column).address}: “${value}” is not a yes/no answer. It was imported as unknown. The original value remains in the source sheet. Use Yes, No, Maybe, or blank and import again to clarify the feedback.`
    )
    return undefined
  }
  fail(
    `“${sheet.name}”, cell ${sheet.getCell(row, column).address}, contains “${value}” instead of a yes/no answer.`,
    'Use Yes, No, Maybe, or leave the cell blank.'
  )
}

const names = {
  students: 'JCIM Students',
  employers: 'JCIM Employers',
  feedback: 'JCIM Feedback',
  schedule: 'JCIM Schedule',
  matches: 'JCIM Matches',
  settings: 'JCIM Settings',
  excitement: 'JCIM Excitement',
  employerFeedback: 'JCIM Employer Feedback'
}
// Form exports start with these columns (response ID, times, email, respondent
// name). They are never used, so JCIM exports leave them out, but tabs pasted
// straight from a form still import.
const formColumns = ['ID', 'Start time', 'Completion time', 'Email', 'Name']
const studentFields = ['Student', 'School', 'Grade', 'Interests']

const headers = {
  students: studentFields,
  employers: ['Employer', 'Industry', 'Capacity', 'Active'],
  feedback: [
    'Student',
    'Wave',
    'Employer',
    'Position',
    'Location',
    'Excitement',
    'Acceptance',
    'Student rating',
    'Employer approval',
    'Transportation',
    'Skills',
    'Employer positions',
    'Employer notes'
  ],
  schedule: ['ID', 'Student', 'Employer', 'Time', 'Round'],
  matches: ['Student', 'Employer', 'Student rating'],
  settings: ['Key', 'Value'],
  // Post-interview employer feedback form answers.
  employerFeedback: [
    'Student',
    'Wave',
    'Employer',
    'Position',
    'Can the student get to the location',
    'Would you offer this student'
  ],
  // Post-interview student excitement form answers.
  excitement: ['Student', 'Employer', 'How excited would you be to work this role?']
}

const exportHeaders = {
  ...headers,
  employers: [
    ...headers.employers,
    'Interview start',
    'Interview end',
    'Interview minutes',
    'Students at once',
    'Roles'
  ],
  schedule: [...headers.schedule, 'Interview minutes'],
  matches: [...headers.matches, 'Role']
}

// Form names are typed by hand, so match them without case or extra spaces.
const loose = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase()

function requiredSheet(workbook: ExcelJS.Workbook, key: keyof typeof names): ExcelJS.Worksheet {
  const sheet = workbook.getWorksheet(names[key])
  if (!sheet)
    fail(
      `Required tab “${names[key]}” is missing.`,
      'Import a complete JCIM export. Keep all six JCIM tabs in the workbook.'
    )
  // Student form headings vary with the question wording, so only the column
  // positions matter there.
  if (key === 'students' || key === 'excitement' || key === 'employerFeedback') return sheet
  headers[key].forEach((header, i) => {
    if (text(sheet, 1, i + 1) !== header)
      fail(
        `“${sheet.name}”, cell ${sheet.getCell(1, i + 1).address}, must have the heading “${header}”.`,
        'Restore the original column headings from a JCIM export and try again.'
      )
  })
  const all = exportHeaders[key]
  for (let index = headers[key].length; index < all.length; index++) {
    const heading = text(sheet, 1, index + 1)
    const hasValues = sheet
      .getColumn(index + 1)
      .values.some((value, row) => row > 1 && value !== null && value !== undefined && value !== '')
    if ((heading || hasValues) && heading !== all[index])
      fail(
        `“${sheet.name}”, cell ${sheet.getCell(1, index + 1).address}, must have the heading “${all[index]}”.`,
        'Restore the scheduling column headings from a JCIM export.'
      )
  }
  return sheet
}

function nonemptyRows(sheet: ExcelJS.Worksheet, visit: (row: number) => void) {
  sheet.eachRow((row, index) => {
    if (index > 1 && row.actualCellCount > 0) visit(index)
  })
}

// Columns a form export adds before its questions. Microsoft Forms may also add
// "Last modified time", so the questions start after whichever of these are present.
const formMetadata = new Set([...formColumns, 'Last modified time'].map((h) => h.toLowerCase()))

function questionStart(sheet: ExcelJS.Worksheet) {
  let column = 1
  while (formMetadata.has(loose(sheet.getCell(1, column).text))) column++
  // A tab without form columns starts with its own headings. Only a form pasted
  // without its heading row (a blank or numeric A1) needs the standard offset.
  if (column > 1) return column
  const first = sheet.getCell(1, 1).text.trim()
  return !first || /^\d+$/.test(first) ? formColumns.length + 1 : 1
}

const isBlankRow = (sheet: ExcelJS.Worksheet, row: number, from: number, count: number) =>
  Array.from({ length: count }, (_, i) => text(sheet, row, from + i)).every((v) => !v)

function addStudent(data: Workspace, student: Student) {
  Object.defineProperty(data.students, student.name, {
    value: student,
    enumerable: true,
    configurable: true,
    writable: true
  })
}

// Reads Student, School, Grade, Interests starting at column `first`. Blank rows give undefined.
function readStudentRow(sheet: ExcelJS.Worksheet, row: number, first: number) {
  if (isBlankRow(sheet, row, first, 4)) return undefined
  return Object.assign(new Student(), {
    name: text(sheet, row, first),
    school: text(sheet, row, first + 1),
    grade: text(sheet, row, first + 2) || undefined,
    interests: text(sheet, row, first + 3)
      .split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean)
  })
}

// Form tabs hold hand-typed names. Resolve them to the workspace's spelling.
function formNames(
  data: Workspace,
  sheet: ExcelJS.Worksheet,
  row: number,
  studentCol: number,
  employerCol: number
) {
  const typedStudent = text(sheet, row, studentCol)
  const typedEmployer = text(sheet, row, employerCol)
  const student =
    Object.keys(data.students).find((n) => loose(n) === loose(typedStudent)) ?? typedStudent
  const employer =
    data.employers.find((e) => loose(e.name) === loose(typedEmployer))?.name ?? typedEmployer
  if (!Object.hasOwn(data.students, student))
    fail(
      `“${sheet.name}”, row ${row}: student “${student || '(blank)'}” is not in the student list.`,
      'Import the student interest form first, or correct the spelling in this row.'
    )
  if (!data.employers.some((e) => e.name === employer))
    fail(
      `“${sheet.name}”, row ${row}: employer “${employer || '(blank)'}” is not in the employer list.`,
      'Add the employer first, or correct the spelling in this row.'
    )
  return { student, employer }
}

function newInterview(student: string, wave: number, employer: string, rank = 0) {
  const created = new InterviewResult(student, String(wave), employer, '', '', '', '', String(rank))
  created.employerPositions = ''
  created.employerNotes = ''
  return created
}

// Employer feedback form row: Student Name, Wave, Employer, Position, Transportation, Offer.
function applyEmployerFeedback(data: Workspace, sheet: ExcelJS.Worksheet, row: number) {
  const formStart = questionStart(sheet)
  if (isBlankRow(sheet, row, formStart, 6)) return false
  const { student, employer } = formNames(data, sheet, row, formStart, formStart + 2)
  const wave = number(sheet, row, formStart + 1, 'wave', 1)
  const position = text(sheet, row, formStart + 3)
  const transport = bool(sheet, row, formStart + 4)
  const accept = bool(sheet, row, formStart + 5)
  const results = data.students[student].interviewResults
  let matching = results.filter((i) => i.business === employer && i.wave === wave)
  if (!matching.length) {
    matching = [newInterview(student, wave, employer)]
    results.push(matching[0])
  }
  for (const result of matching) {
    if (position) result.position = position
    result.employerTransport = transport
    result.employerAccept = accept
  }
  return true
}

// Student excitement form row: Your name, Company name, rating 1 to 5.
function applyExcitement(data: Workspace, sheet: ExcelJS.Worksheet, row: number) {
  const formStart = questionStart(sheet)
  if (isBlankRow(sheet, row, formStart, 3)) return false
  const { student, employer } = formNames(data, sheet, row, formStart, formStart + 1)
  const rank = number(sheet, row, formStart + 2, 'excitement rating', 1, 5)
  const latest = latestInterviews(data.students[student]).find(
    ({ interview }) => interview.business === employer
  )?.interview
  if (latest) latest.rank = rank
  else {
    // No feedback row yet: record the rating as a first-wave interview. Schedule
    // rounds are time slots, not feedback waves.
    const wave = 1
    data.students[student].interviewResults.push(newInterview(student, wave, employer, rank))
  }
  return true
}

function readNative(workbook: ExcelJS.Workbook): Workspace {
  const data = emptyWorkspace()
  const students = requiredSheet(workbook, 'students')
  // Older exports and pasted forms both work: questionStart finds the Student column.
  const first = questionStart(students)
  nonemptyRows(students, (row) => {
    const student = readStudentRow(students, row, first)
    if (!student) return
    if (!student.name || Object.hasOwn(data.students, student.name))
      fail(
        `“${students.name}”, row ${row}: student name is ${student.name ? `a duplicate of “${student.name}”` : 'blank'}.`,
        'Give each student a unique, nonempty name.'
      )
    addStudent(data, student)
  })
  const employers = requiredSheet(workbook, 'employers')
  nonemptyRows(employers, (row) => {
    const name = text(employers, row, 1)
    if (!name || data.employers.some((e) => e.name.toLowerCase() === name.toLowerCase()))
      fail(
        `“${employers.name}”, row ${row}: employer name is blank or duplicated (“${name}”).`,
        'Give each employer a unique name. Keep inactive employers with Active set to No.'
      )
    const active = bool(employers, row, 4)
    if (active === undefined)
      fail(
        `“${employers.name}”, row ${row}: Active is blank or unknown for “${name}”.`,
        'Set Active to Yes or No.'
      )
    const capacity = number(employers, row, 3, 'capacity', 0)
    const { roles, error } = parseRoles(text(employers, row, 9))
    if (error)
      fail(
        `“${employers.name}”, cell ${employers.getCell(row, 9).address}: ${error}`,
        'List roles as “Title: places”, separated by commas, for example “Engineering: 2, HR: 1”. Leave blank for general places.'
      )
    if (roles.length && roles.reduce((sum, r) => sum + r.capacity, 0) !== capacity)
      fail(
        `“${employers.name}”, row ${row}: capacity ${capacity} does not equal the total places in Roles for “${name}”.`,
        'Set Capacity to the sum of the role places, or clear Roles.'
      )
    data.employers.push({
      name,
      industry: text(employers, row, 2),
      capacity,
      ...(roles.length ? { roles } : {}),
      active,
      scheduling: {
        start: text(employers, row, 5) || undefined,
        end: text(employers, row, 6) || undefined,
        durationMinutes: text(employers, row, 7)
          ? number(employers, row, 7, 'interview minutes', 1, 1440)
          : undefined,
        parallelInterviews: text(employers, row, 8)
          ? number(employers, row, 8, 'students at once', 1)
          : undefined
      }
    })
  })
  const feedback = requiredSheet(workbook, 'feedback')
  nonemptyRows(feedback, (row) => {
    const student = text(feedback, row, 1)
    const employer = text(feedback, row, 3)
    checkReferences(data, feedback.name, row, student, employer)
    const rankText = text(feedback, row, 8)
    const rank = rankText ? number(feedback, row, 8, 'student rating', 1, 5) : 0
    const result = new InterviewResult(
      student,
      String(number(feedback, row, 2, 'wave', 1)),
      employer,
      text(feedback, row, 4),
      '',
      '',
      '',
      String(rank)
    )
    result.location = bool(feedback, row, 5)
    result.excitement = bool(feedback, row, 6)
    result.acceptance = bool(feedback, row, 7)
    result.employerAccept = bool(feedback, row, 9)
    result.employerTransport = bool(feedback, row, 10)
    result.employerSkills = bool(feedback, row, 11)
    result.employerPositions = text(feedback, row, 12)
    result.employerNotes = text(feedback, row, 13)
    data.students[student].interviewResults.push(result)
  })
  const schedule = requiredSheet(workbook, 'schedule')
  nonemptyRows(schedule, (row) => {
    const student = text(schedule, row, 2)
    const employer = text(schedule, row, 3)
    checkReferences(data, schedule.name, row, student, employer)
    const time = text(schedule, row, 4)
    const id = text(schedule, row, 1)
    if (!id || data.schedule.some((i) => i.id === id))
      fail(
        `“${schedule.name}”, row ${row}: interview ID is blank or duplicated.`,
        'Give each scheduled interview a unique ID.'
      )
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
      fail(
        `“${schedule.name}”, row ${row}: time “${time}” is invalid.`,
        'Enter the start time as HH:MM, for example 09:30.'
      )
    if (!data.employers.find((e) => e.name === employer)?.active)
      fail(
        `“${schedule.name}”, row ${row}, schedules inactive employer “${employer}”.`,
        'Remove that schedule row or turn the employer on. Keep the employer and feedback rows.'
      )
    data.schedule.push({
      id,
      student,
      employer,
      time,
      round: number(schedule, row, 5, 'round', 1),
      durationMinutes: text(schedule, row, 6)
        ? number(schedule, row, 6, 'interview minutes', 1, 1440)
        : undefined
    })
  })
  // Older exports have no form tabs. Their data then comes from JCIM Feedback only.
  // Employer feedback is applied first, so a new wave it adds is the latest for excitement.
  const employerFeedback = workbook.getWorksheet(names.employerFeedback)
  if (employerFeedback)
    nonemptyRows(employerFeedback, (row) => applyEmployerFeedback(data, employerFeedback, row))
  const excitement = workbook.getWorksheet(names.excitement)
  if (excitement) nonemptyRows(excitement, (row) => applyExcitement(data, excitement, row))
  const matches = requiredSheet(workbook, 'matches')
  nonemptyRows(matches, (row) => {
    const student = text(matches, row, 1)
    const company = text(matches, row, 2)
    checkReferences(data, matches.name, row, student, company)
    const rating = number(matches, row, 3, 'student rating', 1, 5) as 1 | 2 | 3 | 4 | 5
    const employer = data.employers.find((e) => e.name === company)!
    const interview = latestInterviews(data.students[student]).find(
      ({ interview: i }) => i.business === company && i.employerAccept === true && i.rank === rating
    )?.interview
    const roleText = text(matches, row, 4)
    const role = employerRoles(employer).find((r) =>
      r.title === null ? !roleText : sameRole(r.title, roleText)
    )
    if (
      !employer.active ||
      !interview ||
      !role ||
      !canFillRole(data.students[student].interests, role) ||
      data.placements.some((p) => p.student === student) ||
      data.placements.filter((p) => p.company === company && sameRole(p.role, role.title)).length >=
        role.capacity
    )
      fail(
        `“${matches.name}”, row ${row}: placement of “${student}” with “${company}” is not valid.`,
        'Check employer status, role and capacity, employer approval, student rating, and duplicate placements. Then generate matching again.'
      )
    data.placements.push({ student, company, role: role.title, rating })
  })
  const settings = requiredSheet(workbook, 'settings')
  const values = new Map<string, string>()
  nonemptyRows(settings, (row) => values.set(text(settings, row, 1), text(settings, row, 2)))
  if (values.get('Format version') !== '1')
    fail(
      '“JCIM Settings”: unsupported or missing Format version.',
      'Use a complete export from this version of JCIM. Keep Format version set to 1.'
    )
  const savedBank = values.get('Industry bank')
  if (savedBank) {
    let bank: unknown
    try {
      bank = JSON.parse(savedBank)
    } catch {
      fail(
        '“JCIM Settings”: Industry bank is not a valid list.',
        'Restore the Industry bank setting from a JCIM export, or remove that setting to rebuild the options from students and employers.'
      )
    }
    if (
      !Array.isArray(bank) ||
      !bank.every((name: unknown) => typeof name === 'string' && name.trim())
    )
      fail(
        '“JCIM Settings”: Industry bank must contain only nonempty industry names.',
        'Restore the Industry bank setting from a JCIM export, or remove that setting to rebuild it.'
      )
    data.industries = bank as string[]
  }
  const hasScheduleSettings = ['Schedule start', 'Schedule end', 'Default interview minutes'].some(
    (key) => values.has(key)
  )
  if (hasScheduleSettings) {
    const duration = Number(values.get('Default interview minutes'))
    data.scheduleSettings = {
      start: values.get('Schedule start') ?? '',
      end: values.get('Schedule end') ?? '',
      durationMinutes: duration
    }
  } else data.scheduleSettings = scheduleSettings(data)
  data.interviewDate = values.get('Interview date') ?? ''
  if (
    data.interviewDate &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(data.interviewDate) ||
      !Number.isFinite(Date.parse(data.interviewDate)) ||
      new Date(data.interviewDate).toISOString().slice(0, 10) !== data.interviewDate)
  )
    fail(
      '“JCIM Settings”: Interview date is invalid.',
      'Use a real calendar date in YYYY-MM-DD format or leave it blank.'
    )
  for (const key of ['Schedule approved', 'Matching approved']) {
    if (!['Yes', 'No'].includes(values.get(key) ?? ''))
      fail(
        `“JCIM Settings”: “${key}” must be Yes or No.`,
        'Restore the approval setting from a complete JCIM export.'
      )
  }
  data.scheduleApproved = values.get('Schedule approved') === 'Yes'
  data.matchingApproved = values.get('Matching approved') === 'Yes'
  if (data.scheduleApproved && (!data.schedule.length || !data.interviewDate))
    fail(
      '“JCIM Settings”: schedule is approved without interviews or an interview date.',
      'Set Schedule approved to No, or restore the schedule and interview date.'
    )
  if (data.matchingApproved && !data.placements.length)
    fail(
      '“JCIM Settings”: matching is approved without placements.',
      'Set Matching approved to No, or restore the placements.'
    )
  const issue = scheduleIssues(data)[0]
  if (issue) {
    let row: number | undefined
    if (issue.id)
      nonemptyRows(schedule, (index) => {
        if (text(schedule, index, 1) === issue.id) row = index
      })
    if (issue.employer)
      nonemptyRows(employers, (index) => {
        if (text(employers, index, 1) === issue.employer) row = index
      })
    fail(
      `“${issue.id ? schedule.name : issue.employer ? employers.name : settings.name}”${row ? `, row ${row}` : ''}: ${issue.detail}`,
      'Correct the interview times, duration, employer interview limits, or schedule hours, then import again. Student interviews must not overlap.'
    )
  }
  return rememberIndustries(data)
}

function checkReferences(
  data: Workspace,
  sheet: string,
  row: number,
  student: string,
  employer: string
) {
  if (!Object.hasOwn(data.students, student))
    fail(
      `“${sheet}”, row ${row}: student “${student || '(blank)'}” is missing from “JCIM Students”.`,
      'Add the student to JCIM Students or correct the spelling in this row.'
    )
  if (!data.employers.some((e) => e.name === employer))
    fail(
      `“${sheet}”, row ${row}: employer “${employer || '(blank)'}” is missing from “JCIM Employers”.`,
      'Add the employer to JCIM Employers or correct the spelling in this row.'
    )
}

type FormKind = 'students' | 'excitement' | 'employerFeedback'

// A form export starts with Id, Start time, Completion time, Email, Name (and maybe
// Last modified time). The question headings after those say which form it is.
function formKind(sheet: ExcelJS.Worksheet): FormKind | undefined {
  if (loose(sheet.getCell(1, 1).text) !== 'id') return undefined
  const start = questionStart(sheet)
  const questions = Array.from({ length: 6 }, (_, i) => loose(sheet.getCell(1, start + i).text))
  if (questions.some((q) => q.includes('would you offer')) || questions.includes('wave'))
    return 'employerFeedback'
  if (questions.some((q) => q.includes('excited'))) return 'excitement'
  if (questions.slice(0, 4).every(Boolean)) return 'students'
  return undefined
}

// Merges form responses into the current workspace. Rows that cannot be used
// are skipped with a note, so one typo does not block the rest of the form.
function readForms(
  forms: { sheet: ExcelJS.Worksheet; kind: FormKind }[],
  current: Workspace
): { workspace: Workspace; warnings: string[] } {
  const data = structuredClone(current)
  const warnings: string[] = []
  const counts = { students: 0, excitement: 0, employerFeedback: 0 }
  const order: FormKind[] = ['students', 'employerFeedback', 'excitement']
  for (const kind of order)
    for (const { sheet } of forms.filter((f) => f.kind === kind))
      nonemptyRows(sheet, (row) => {
        try {
          if (kind === 'students') {
            const student = readStudentRow(sheet, row, questionStart(sheet))
            if (!student) return
            if (!student.name)
              fail(`“${sheet.name}”, row ${row}: student name is blank.`, 'Fill in the name.')
            const existing = Object.values(data.students).find(
              (s) => loose(s.name) === loose(student.name)
            )
            // A later response from the same student replaces their earlier answers.
            if (existing)
              Object.assign(existing, {
                school: student.school,
                grade: student.grade,
                interests: student.interests
              })
            else addStudent(data, student)
            counts.students++
          } else if (
            kind === 'employerFeedback'
              ? applyEmployerFeedback(data, sheet, row)
              : applyExcitement(data, sheet, row)
          )
            counts[kind]++
        } catch (error) {
          if (!(error instanceof WorkbookIssue)) throw error
          warnings.push(`${error.issue.detail} This row was skipped. ${error.issue.fix}`)
        }
      })
  // New ratings or employer answers can change the best matches.
  if (counts.excitement || counts.employerFeedback) data.matchingApproved = false
  const summary = [
    counts.students && `${counts.students} student responses`,
    counts.employerFeedback && `${counts.employerFeedback} employer feedback responses`,
    counts.excitement && `${counts.excitement} excitement ratings`
  ].filter(Boolean)
  warnings.unshift(
    `Added ${summary.join(', ') || 'no responses'} to the current data. Nothing else was changed.`
  )
  return { workspace: rememberIndustries(data), warnings }
}

export function readWorkbook(
  workbook: ExcelJS.Workbook,
  current: Workspace = emptyWorkspace()
): {
  workspace: Workspace
  warnings: string[]
  /** True when form responses were added to `current` instead of replacing it. */
  merged?: boolean
} {
  if (workbook.worksheets.some((s) => s.name.startsWith('JCIM ')))
    return { workspace: readNative(workbook), warnings: [] }
  const data = emptyWorkspace()
  const warnings: string[] = []
  const studentSheet = workbook.worksheets.find((s) => /student good fit/i.test(s.name))
  const employerSheet = workbook.worksheets.find((s) => /employer good fit/i.test(s.name))
  if (!studentSheet && !employerSheet) {
    const forms = workbook.worksheets.flatMap((sheet) => {
      const kind = formKind(sheet)
      return kind ? [{ sheet, kind }] : []
    })
    if (forms.length) return { ...readForms(forms, current), merged: true }
  }
  if (!studentSheet || !employerSheet)
    fail(
      `Missing ${!studentSheet ? '“Student Good Fit”' : ''}${!studentSheet && !employerSheet ? ' and ' : ''}${!employerSheet ? '“Employer Good Fit”' : ''} tabs. Found: ${workbook.worksheets.map((s) => `“${s.name}”`).join(', ') || 'no worksheets'}.`,
      'Choose a student interest, excitement, or employer feedback form export, the full internship tracker with both Good Fit tabs, or a complete JCIM export. CSV and older .xls files are not supported.'
    )
  const waves = new Map<number, number>()
  studentSheet.getRow(2).eachCell((cell, col) => {
    const match = /^wave\s*#\s*(\d+)$/i.exec(cell.text.trim())
    if (match && !waves.has(Number(match[1]))) waves.set(Number(match[1]), col)
  })
  if (!waves.size)
    fail(
      `“${studentSheet.name}”, row 2, has no Wave #1 / Wave #2 headings.`,
      'Restore the Wave # headings in row 2 above each group of student columns.'
    )
  for (const [wave, col] of waves) {
    if (wave < 1)
      fail(
        `“${studentSheet.name}”, row 2: wave must be at least 1.`,
        'Use Wave #1, Wave #2, and so on.'
      )
    let current: Student | undefined
    studentSheet.getColumn(col).eachCell((_cell, row) => {
      if (row < 3) return
      const value = text(studentSheet, row, col)
      if (!value) return
      if (Number.isNaN(Number(value))) {
        if (!Object.hasOwn(data.students, value)) {
          const student = new Student()
          student.name = value
          Object.defineProperty(data.students, value, {
            value: student,
            enumerable: true,
            writable: true,
            configurable: true
          })
        }
        current = data.students[value]
      } else {
        const business = text(studentSheet, row, col + 1)
        if (!business) return
        if (!current)
          fail(
            `“${studentSheet.name}”, row ${row}, has an interview with “${business}” before a student name.`,
            'Add the student name above the interview rows in this wave.'
          )
        const rankValue = text(studentSheet, row, col + 6)
        const rank = rankValue ? number(studentSheet, row, col + 6, 'student rating', 1, 5) : 0
        const result = new InterviewResult(
          current.name,
          String(wave),
          business,
          text(studentSheet, row, col + 2),
          '',
          '',
          '',
          String(rank)
        )
        result.location = bool(studentSheet, row, col + 3, warnings)
        result.excitement = bool(studentSheet, row, col + 4, warnings)
        result.acceptance = bool(studentSheet, row, col + 5, warnings)
        current.interviewResults.push(result)
      }
    })
  }
  if (!Object.keys(data.students).length)
    fail(
      `“${studentSheet.name}” contains no student names under the wave headings.`,
      'Add student names and their interview rows starting in row 3.'
    )
  const employerNames = new Set(
    Object.values(data.students).flatMap((s) => s.interviewResults.map((i) => i.business))
  )
  const groups: number[] = []
  employerSheet.getRow(2).eachCell((cell, col) => {
    if (/^student names?$/i.test(cell.text.trim())) groups.push(col)
  })
  if (!groups.length)
    fail(
      `“${employerSheet.name}”, row 2, has no “Student Names” headings.`,
      'Restore each employer group: Student Names, employer name, Transportation, Skills, Positions, and optional Notes.'
    )
  for (const [index, col] of groups.entries()) {
    const employer = text(employerSheet, 2, col + 1)
    if (!employer) {
      let hasData = false
      employerSheet.getColumn(col).eachCell((cell, row) => {
        if (row > 2 && cell.text.trim()) hasData = true
      })
      if (hasData)
        fail(
          `“${employerSheet.name}”, cell ${employerSheet.getCell(2, col + 1).address}: employer name is blank above student feedback.`,
          'Enter the employer’s name in the heading above the yes/no approval column.'
        )
      continue
    }
    employerNames.add(employer)
    const end = groups[index + 1] ?? employerSheet.columnCount + 1
    const columns = new Map<string, number>()
    for (let c = col + 2; c < end; c++) columns.set(text(employerSheet, 2, c).toLowerCase(), c)
    const missing = ['transportation', 'skills', 'positions'].filter((h) => !columns.has(h))
    if (missing.length)
      fail(
        `“${employerSheet.name}”, row 2: “${employer}” is missing ${missing.join(', ')} headings.`,
        'Restore those headings inside this employer’s group. Optional Notes may appear in any order.'
      )
    employerSheet.getColumn(col).eachCell((_cell, row) => {
      if (row < 3) return
      const name = text(employerSheet, row, col)
      if (!name) return
      const results = Object.hasOwn(data.students, name)
        ? data.students[name].interviewResults.filter((i) => i.business === employer)
        : []
      if (!results.length) {
        warnings.push(
          `“${employerSheet.name}”, row ${row}: feedback for “${name}” at “${employer}” has no matching student interview. It is retained in the source sheet but is not used for matching. Correct the names or add the interview in Student Good Fit.`
        )
        return
      }
      const notesCol = columns.get('notes') ?? columns.get('')
      for (const result of results) {
        result.employerAccept = bool(employerSheet, row, col + 1, warnings)
        result.employerTransport = bool(
          employerSheet,
          row,
          columns.get('transportation')!,
          warnings
        )
        result.employerSkills = bool(employerSheet, row, columns.get('skills')!, warnings)
        result.employerPositions = text(employerSheet, row, columns.get('positions')!)
        result.employerNotes = notesCol ? text(employerSheet, row, notesCol) : ''
      }
    })
  }
  data.employers = [...employerNames].map((name) => ({
    name,
    industry: '',
    capacity: 0,
    active: true
  }))
  const potential = workbook.getWorksheet('Potential Employers')
  if (potential) {
    potential.eachRow((_row, row) => {
      if (row < 2) return
      const name = text(potential, row, 1)
      const industry = text(potential, row, 3)
      data.industries = [...(data.industries ?? []), industry]
      const employer = data.employers.find((e) => e.name === name)
      if (!employer) return
      employer.industry = industry
      const value = potential.getCell(row, 8).value
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
        employer.capacity = value
    })
  }
  for (const sheet of workbook.worksheets.filter((s) =>
    /student.*(survey|interest)/i.test(s.name)
  )) {
    let nameCol = 0,
      schoolCol = 0,
      interestCol = 0
    sheet.getRow(1).eachCell((cell, col) => {
      if (/^name\s*\(/i.test(cell.text)) nameCol = col
      if (/^school$/i.test(cell.text)) schoolCol = col
      if (/career pathways/i.test(cell.text)) interestCol = col
    })
    if (!nameCol) continue
    sheet.eachRow((_row, row) => {
      if (row < 2) return
      const name = text(sheet, row, nameCol)
      const interests = interestCol
        ? text(sheet, row, interestCol)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : []
      data.industries = [...(data.industries ?? []), ...interests]
      if (!Object.hasOwn(data.students, name)) return
      if (schoolCol) data.students[name].school = text(sheet, row, schoolCol)
      if (interestCol) data.students[name].interests = interests
    })
  }
  const missingCapacity = data.employers.filter((e) => e.capacity === 0)
  if (missingCapacity.length)
    warnings.unshift(
      `${missingCapacity.length} employers have no confirmed capacity. Set their internship places on the Employers page before matching. No capacity was assumed.`
    )
  return { workspace: rememberIndustries(data), warnings }
}

const answer = (value: boolean | undefined) => (value === undefined ? '' : value ? 'Yes' : 'No')

export function writeWorkspace(workbook: ExcelJS.Workbook, data: Workspace): ExcelJS.Workbook {
  data = rememberIndustries(data)
  // Only the app-owned tabs are replaced. Original tracker worksheets stay intact.
  for (const [key, name] of Object.entries(names)) {
    const existing = workbook.getWorksheet(name)
    if (existing) workbook.removeWorksheet(existing.id)
    const sheet = workbook.addWorksheet(name)
    sheet.addRow(exportHeaders[key as keyof typeof headers])
    sheet.views = [{ state: 'frozen', ySplit: 1 }]
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF172338' } }
    sheet.getRow(1).height = 28
    sheet.columns.forEach((column) => {
      column.width = 25
    })
    sheet.getColumn(1).width = 32
    sheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: exportHeaders[key as keyof typeof headers].length }
    }
  }
  const students = workbook.getWorksheet(names.students)!
  const feedback = workbook.getWorksheet(names.feedback)!
  for (const student of Object.values(data.students)) {
    students.addRow([
      student.name,
      student.school ?? '',
      student.grade ?? '',
      student.interests?.join(', ') ?? ''
    ])
    for (const i of student.interviewResults)
      feedback.addRow([
        student.name,
        i.wave,
        i.business,
        i.position,
        answer(i.location),
        answer(i.excitement),
        answer(i.acceptance),
        i.rank || '',
        answer(i.employerAccept),
        answer(i.employerTransport),
        answer(i.employerSkills),
        i.employerPositions ?? '',
        i.employerNotes ?? ''
      ])
  }
  for (const e of data.employers)
    workbook
      .getWorksheet(names.employers)!
      .addRow([
        e.name,
        e.industry,
        e.capacity,
        answer(e.active),
        e.scheduling?.start ?? '',
        e.scheduling?.end ?? '',
        e.scheduling?.durationMinutes ?? '',
        e.scheduling?.parallelInterviews ?? '',
        formatRoles(e.roles)
      ])
  for (const i of data.schedule)
    workbook
      .getWorksheet(names.schedule)!
      .addRow([i.id, i.student, i.employer, i.time, i.round, i.durationMinutes ?? ''])
  for (const p of data.placements)
    workbook.getWorksheet(names.matches)!.addRow([p.student, p.company, p.rating, p.role ?? ''])
  const employerFeedback = workbook.getWorksheet(names.employerFeedback)!
  for (const student of Object.values(data.students))
    for (const i of student.interviewResults)
      if (i.employerAccept !== undefined || i.employerTransport !== undefined)
        employerFeedback.addRow([
          student.name,
          i.wave,
          i.business,
          i.position,
          answer(i.employerTransport),
          answer(i.employerAccept)
        ])
  const excitement = workbook.getWorksheet(names.excitement)!
  for (const student of Object.values(data.students))
    for (const { interview } of latestInterviews(student))
      if (interview.rank >= 1 && interview.rank <= 5)
        excitement.addRow([student.name, interview.business, interview.rank])
  const settings = workbook.getWorksheet(names.settings)!
  settings.addRows([
    ['Format version', '1'],
    ['Interview date', data.interviewDate],
    ['Schedule approved', answer(data.scheduleApproved)],
    ['Matching approved', answer(data.matchingApproved)],
    ['Industry bank', JSON.stringify(data.industries)],
    ['Schedule start', scheduleSettings(data).start],
    ['Schedule end', scheduleSettings(data).end],
    ['Default interview minutes', scheduleSettings(data).durationMinutes]
  ])
  // Validate exported data using the same strict rules as a later import.
  readNative(workbook)
  return workbook
}

const spreadsheetNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

// Microsoft Forms exports are valid .xlsx files that ExcelJS cannot read:
// - every spreadsheet element carries a namespace prefix (<x:workbook>, <x:row>),
//   while ExcelJS only recognises unprefixed names;
// - docProps/core.xml omits the cp: prefix ExcelJS expects. It only holds
//   metadata such as the author, so it is dropped;
// - links between parts use absolute paths (/xl/tables/table1.xml), while
//   ExcelJS only follows relative ones (../tables/table1.xml).
async function repairWorkbook(bytes: Buffer | ArrayBuffer) {
  const zip = await JSZip.loadAsync(bytes)
  zip.remove('docProps/core.xml')
  for (const file of zip.file(/\.rels$/)) {
    // xl/worksheets/_rels/sheet1.xml.rels describes links from xl/worksheets.
    const from = posix.dirname(posix.dirname(file.name))
    const rels = await file.async('string')
    zip.file(
      file.name,
      rels.replace(
        /Target="\/([^"]*)"/g,
        (_match, target: string) => `Target="${posix.relative(from === '.' ? '' : from, target)}"`
      )
    )
  }
  for (const file of zip.file(/\.xml$/)) {
    const xml = await file.async('string')
    const prefix = xml.match(new RegExp(`xmlns:(\\w+)="${spreadsheetNamespace}"`))?.[1]
    if (!prefix) continue
    zip.file(
      file.name,
      xml
        .replace(new RegExp(`<(/?)${prefix}:`, 'g'), '<$1')
        .replace(`xmlns:${prefix}="${spreadsheetNamespace}"`, `xmlns="${spreadsheetNamespace}"`)
    )
  }
  return zip.generateAsync({ type: 'nodebuffer' })
}

// ExcelJS declares its own Buffer type, which Node's Buffer type no longer matches.
async function parseBytes(bytes: Buffer | ArrayBuffer) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(bytes as unknown as Parameters<ExcelJS.Xlsx['load']>[0])
  return workbook
}

// Loads .xlsx bytes, repairing Microsoft Forms exports when ExcelJS rejects them.
export async function loadWorkbook(bytes: Buffer | ArrayBuffer): Promise<ExcelJS.Workbook> {
  try {
    return await parseBytes(bytes)
  } catch (error) {
    const repaired = await repairWorkbook(bytes).catch(() => undefined)
    if (!repaired) throw error
    // If the repair does not help, report the original problem.
    return parseBytes(repaired).catch(() => {
      throw error
    })
  }
}

export function fileError(error: unknown, action: 'import' | 'export', path: string): SheetError {
  if (error instanceof WorkbookIssue)
    return {
      ...error.issue,
      title: action === 'export' ? 'Export failed' : error.issue.title
    }
  const reason = error instanceof Error ? error.message : String(error)
  let fix =
    action === 'import'
      ? 'Open the file in Excel, save it as an .xlsx workbook, close it, and try again.'
      : 'Choose a writable folder, close the destination file in Excel, and try exporting again.'
  if (/EACCES|EPERM|EBUSY/i.test(reason))
    fix = 'Close the file in Excel and choose a folder you can write to, such as Documents.'
  if (/ENOENT/i.test(reason))
    fix =
      action === 'export'
        ? 'The saved source workbook or destination folder is missing. Re-import the source workbook if its saved copy is unavailable, then choose an existing destination folder.'
        : 'The selected file was moved or deleted. Choose an existing .xlsx file.'
  if (/ENOSPC/i.test(reason))
    fix = `Free some disk space or choose another drive, then ${action} again.`
  return {
    title: action === 'import' ? 'Import failed' : 'Export failed',
    detail: `${action === 'import' ? 'Reading' : 'Writing'} “${path}” failed. Reason: ${reason}`,
    fix
  }
}
