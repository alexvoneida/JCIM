// @vitest-environment node
import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'
import { emptyWorkspace } from '../shared/workspace'
import { Student } from '../shared/student'
import { InterviewResult } from '../shared/interviewResult'
import JSZip from 'jszip'
import { fileError, loadWorkbook, readWorkbook, writeWorkspace, WorkbookIssue } from './workbook'

function fixture() {
  const data = emptyWorkspace()
  const student = new Student()
  student.name = 'Alice'
  student.school = 'Lakewood High School'
  student.interests = ['Engineering', 'Finance']
  const interview = new InterviewResult('Alice', '1', 'Aero', 'Engineer', 'Yes', 'Yes', 'Yes', '5')
  interview.setEmployerData('Yes', 'Yes', 'Yes', 'Engineer', 'Excellent interview')
  student.interviewResults.push(interview)
  data.students.Alice = student
  data.employers = [
    { name: 'Aero', industry: 'Aerospace', capacity: 1, active: true },
    { name: 'Paused', industry: 'Software', capacity: 2, active: false }
  ]
  data.schedule = [{ id: 'one', student: 'Alice', employer: 'Aero', time: '09:00', round: 1 }]
  data.placements = [{ student: 'Alice', company: 'Aero', rating: 5 }]
  data.interviewDate = '2026-10-15'
  data.scheduleApproved = true
  data.matchingApproved = true
  return data
}

function legacy() {
  const workbook = new ExcelJS.Workbook()
  const students = workbook.addWorksheet('Student Good Fit')
  students.addRow([
    '',
    'Business',
    'Position',
    'Location',
    'Excitement',
    'Acceptance',
    'Overall Rank'
  ])
  students.addRow(Array(7).fill('Wave #1'))
  students.addRow(['Alice'])
  students.addRow([1, 'Aero', 'Engineer', 'Yes', 'Yes', 'Yes', 5])
  const employers = workbook.addWorksheet('Employer Good Fit')
  employers.addRow(['All Waves'])
  employers.addRow([
    'Student Names',
    'Aero',
    'Transportation',
    'Notes',
    'Skills',
    'Positions',
    'Student Names',
    'Paused',
    'Skills',
    'Positions',
    'Transportation'
  ])
  employers.addRow(['Alice', 'Yes', 'Yes', 'Great fit', 'Yes', 'Engineer'])
  return workbook
}

describe('workbook import and export', () => {
  it('round trips feedback, inactive employers, schedules, placements, and approval through xlsx bytes', async () => {
    const source = new ExcelJS.Workbook()
    const original = source.addWorksheet('Original Tracker')
    original.getCell('A1').value = 'Keep this employer'
    original.getCell('B2').value = { formula: '1+2', result: 3 }
    original.getCell('A1').font = { bold: true }
    writeWorkspace(source, fixture())
    const loaded = new ExcelJS.Workbook()
    await loaded.xlsx.load(await source.xlsx.writeBuffer())
    const { workspace } = readWorkbook(loaded)
    expect(workspace).toMatchObject(fixture())
    expect(loaded.getWorksheet('Original Tracker')!.getCell('A1').value).toBe('Keep this employer')
    expect(loaded.getWorksheet('Original Tracker')!.getCell('A1').font.bold).toBe(true)
    expect(loaded.getWorksheet('Original Tracker')!.getCell('B2').value).toEqual({
      formula: '1+2',
      result: 3
    })
    writeWorkspace(loaded, workspace)
    expect(loaded.worksheets.filter((s) => s.name === 'JCIM Employers')).toHaveLength(1)
  })
  it('reads variable employer groups and preserves employers without feedback', () => {
    const { workspace, warnings } = readWorkbook(legacy())
    expect(workspace.students.Alice.interviewResults[0]).toMatchObject({
      employerAccept: true,
      employerNotes: 'Great fit',
      employerPositions: 'Engineer',
      rank: 5
    })
    expect(workspace.employers).toHaveLength(2)
    expect(workspace.employers.every((e) => e.capacity === 0)).toBe(true)
    expect(warnings[0]).toContain('no confirmed capacity')
  })
  it('gives the exact missing tab and repair instruction', () => {
    const workbook = new ExcelJS.Workbook()
    workbook.addWorksheet('Other Data')
    try {
      readWorkbook(workbook)
      expect.fail('Expected import to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(WorkbookIssue)
      expect((error as WorkbookIssue).issue.detail).toContain('Student Good Fit')
      expect((error as WorkbookIssue).issue.detail).toContain('Other Data')
      expect((error as WorkbookIssue).issue.fix).toContain('full internship tracker')
    }
  })
  it('rejects invalid ratings with sheet and cell instead of silently making placements', () => {
    const workbook = legacy()
    workbook.getWorksheet('Student Good Fit')!.getCell('G4').value = 9
    expect(() => readWorkbook(workbook)).toThrow(/Student Good Fit.*G4.*9/)
  })
  it('reports orphan feedback with row and employer', () => {
    const workbook = legacy()
    workbook.getWorksheet('Employer Good Fit')!.getCell('A3').value = 'Missing Student'
    const { warnings } = readWorkbook(workbook)
    expect(warnings.some((w) => /row 3.*Missing Student.*Aero/.test(w))).toBe(true)
  })
  it('rejects an inactive employer in a final match and keeps all employer rows in export', () => {
    const workbook = writeWorkspace(new ExcelJS.Workbook(), fixture())
    workbook.getWorksheet('JCIM Employers')!.getCell('D2').value = 'No'
    expect(() => readWorkbook(workbook)).toThrow(/schedules inactive employer/)
    workbook.getWorksheet('JCIM Schedule')!.spliceRows(2, 1)
    expect(() => readWorkbook(workbook)).toThrow(/placement.*not valid/)
  })
  it('rejects missing native tabs and invalid employer capacity', () => {
    const workbook = writeWorkspace(new ExcelJS.Workbook(), fixture())
    workbook.getWorksheet('JCIM Employers')!.getCell('C2').value = -1
    expect(() => readWorkbook(workbook)).toThrow(/JCIM Employers.*C2.*capacity/)
    workbook.removeWorksheet('JCIM Employers')
    expect(() => readWorkbook(workbook)).toThrow(/Required tab.*JCIM Employers/)
  })
  it('rejects overlapping interviews beyond the company limit even when start times differ', () => {
    const data = fixture()
    data.students.Bob = Object.assign(new Student(), { name: 'Bob' })
    const workbook = writeWorkspace(new ExcelJS.Workbook(), data)
    workbook.getWorksheet('JCIM Schedule')!.addRow(['two', 'Bob', 'Aero', '09:15', 1])
    expect(() => readWorkbook(workbook)).toThrow(/booked twice/)
  })
  it('describes filesystem failures with specific next steps', () => {
    expect(fileError(new Error('ENOSPC: no space left'), 'export', '/backup.xlsx').fix).toContain(
      'disk space'
    )
    expect(fileError(new Error('ENOENT: source missing'), 'export', '/backup.xlsx').fix).toContain(
      'saved source workbook'
    )
    expect(fileError(new Error('EPERM: file locked'), 'export', '/backup.xlsx').fix).toContain(
      'Close the file'
    )
  })
})

it('round trips parallel interviews, company hours and lengths, and individual duration overrides', async () => {
  const data = fixture()
  data.scheduleSettings = { start: '08:00', end: '12:00', durationMinutes: 20 }
  data.employers[0].scheduling = {
    start: '09:00',
    end: '11:00',
    durationMinutes: 15,
    parallelInterviews: 2
  }
  data.students.Bob = Object.assign(new Student(), { name: 'Bob', school: '', interests: [] })
  data.schedule.push({
    id: 'two',
    student: 'Bob',
    employer: 'Aero',
    time: '09:00',
    round: 1,
    durationMinutes: 10
  })
  const exported = writeWorkspace(new ExcelJS.Workbook(), data)
  const loaded = new ExcelJS.Workbook()
  await loaded.xlsx.load(await exported.xlsx.writeBuffer())
  expect(readWorkbook(loaded).workspace).toMatchObject(data)
  expect(loaded.getWorksheet('JCIM Employers')!.getCell('H2').value).toBe(2)
  expect(loaded.getWorksheet('JCIM Schedule')!.getCell('F3').value).toBe(10)
  // Parallel capacity never permits a student to interview at two companies at once.
  loaded.getWorksheet('JCIM Employers')!.getCell('D3').value = 'Yes'
  loaded.getWorksheet('JCIM Schedule')!.addRow(['three', 'Alice', 'Paused', '09:00', 1, 10])
  expect(() => readWorkbook(loaded)).toThrow(/JCIM Schedule.*row 2.*Alice is booked twice/)
})

it('reads older JCIM exports without optional columns or schedule settings', () => {
  const data = fixture()
  data.schedule[0].time = '18:00'
  const workbook = writeWorkspace(new ExcelJS.Workbook(), data)
  workbook.getWorksheet('JCIM Employers')!.spliceColumns(5, 5)
  workbook.getWorksheet('JCIM Matches')!.spliceColumns(4, 1)
  workbook.getWorksheet('JCIM Schedule')!.spliceColumns(6, 1)
  const settings = workbook.getWorksheet('JCIM Settings')!
  for (let row = settings.rowCount; row >= 2; row--)
    if (
      ['Schedule start', 'Schedule end', 'Default interview minutes'].includes(
        settings.getCell(row, 1).text
      )
    )
      settings.spliceRows(row, 1)
  const imported = readWorkbook(workbook).workspace
  expect(imported.scheduleSettings).toEqual({ start: '09:00', end: '18:30', durationMinutes: 30 })
  expect(imported.schedule[0].time).toBe('18:00')
})

it('gives precise worksheet locations for invalid durations, employer limits, hours, and optional headings', () => {
  const workbook = writeWorkspace(new ExcelJS.Workbook(), fixture())
  const employers = workbook.getWorksheet('JCIM Employers')!
  employers.getCell('H2').value = 0
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Employers.*H2.*students at once/)
  employers.getCell('H2').value = 2
  employers.getCell('E2').value = '07:00'
  expect(() => readWorkbook(workbook)).toThrow(
    /JCIM Employers.*row 2.*outside the overall schedule window/
  )
  employers.getCell('E2').value = ''
  workbook.getWorksheet('JCIM Schedule')!.getCell('F2').value = -5
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Schedule.*F2.*interview minutes/)
  workbook.getWorksheet('JCIM Schedule')!.getCell('F2').value = ''
  employers.getCell('H1').value = ''
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Employers.*H1.*Students at once/)
})

it('imports nonstandard legacy answers as unknown with a specific cell note', () => {
  const workbook = legacy()
  workbook.getWorksheet('Student Good Fit')!.getCell('F4').value = 'Other'
  const { workspace, warnings } = readWorkbook(workbook)
  expect(workspace.students.Alice.interviewResults[0].acceptance).toBeUndefined()
  expect(warnings.some((w) => /Student Good Fit.*F4.*other.*unknown/.test(w))).toBe(true)
})
it('rejects a placement that contradicts a later interview round', () => {
  const data = fixture()
  const later = new InterviewResult('Alice', '2', 'Aero', 'Engineer', '', '', '', '5')
  later.employerAccept = false
  data.students.Alice.interviewResults.push(later)
  expect(() => writeWorkspace(new ExcelJS.Workbook(), data)).toThrow(/placement.*not valid/)
})

it('round trips the shared industry bank including options no longer assigned to anyone', async () => {
  const data = fixture()
  data.industries = ['Renewable energy', 'Architecture']
  const exported = writeWorkspace(new ExcelJS.Workbook(), data)
  const loaded = new ExcelJS.Workbook()
  await loaded.xlsx.load(await exported.xlsx.writeBuffer())
  const imported = readWorkbook(loaded).workspace
  expect(imported.industries).toEqual(
    ['Architecture', 'Aerospace', 'Engineering', 'Finance', 'Renewable energy', 'Software'].sort(
      (a, b) => a.localeCompare(b)
    )
  )
  loaded.getWorksheet('JCIM Settings')!.eachRow((row) => {
    if (row.getCell(1).text === 'Industry bank') row.getCell(2).value = 'not a list'
  })
  expect(() => readWorkbook(loaded)).toThrow(/Industry bank is not a valid list/)
})
it('includes industry options from unmatched survey students and potential employers', () => {
  const workbook = legacy()
  const employers = workbook.addWorksheet('Potential Employers')
  employers.addRow(['Employer', 'Contact', 'Industry'])
  employers.addRow(['Not interviewed', '', 'Architecture'])
  const survey = workbook.addWorksheet('Student Survey Responses')
  survey.addRow(['Name (First & Last)', 'Tell us which career pathways interest you most.'])
  survey.addRow(['Not interviewed', 'Public Health, Finance'])
  expect(readWorkbook(workbook).workspace.industries).toEqual([
    'Architecture',
    'Finance',
    'Public Health'
  ])
})

it('round trips employer roles, tags and the role of each placement', async () => {
  const data = fixture()
  data.employers[0] = {
    ...data.employers[0],
    capacity: 3,
    roles: [
      { title: 'Engineering', capacity: 2 },
      { title: 'HR', capacity: 1, tags: ['Human Resources', 'Business'] }
    ]
  }
  data.placements = [{ student: 'Alice', company: 'Aero', role: 'Engineering', rating: 5 }]
  const exported = writeWorkspace(new ExcelJS.Workbook(), data)
  const loaded = new ExcelJS.Workbook()
  await loaded.xlsx.load(await exported.xlsx.writeBuffer())
  expect(loaded.getWorksheet('JCIM Employers')!.getCell('I2').value).toBe(
    'Engineering: 2, HR [Human Resources, Business]: 1'
  )
  expect(readWorkbook(loaded).workspace).toMatchObject(data)
  // Alice's interests are Engineering and Finance, so an HR placement is rejected.
  loaded.getWorksheet('JCIM Matches')!.getCell('D2').value = 'HR'
  expect(() => readWorkbook(loaded)).toThrow(/JCIM Matches.*row 2.*not valid/)
  loaded.getWorksheet('JCIM Matches')!.getCell('D2').value = 'Engineering'
  loaded.getWorksheet('JCIM Employers')!.getCell('C2').value = 5
  expect(() => readWorkbook(loaded)).toThrow(/JCIM Employers.*row 2.*capacity 5/)
})

// Replaces a JCIM tab with a form export pasted in whole, heading row included.
function pasteForm(
  workbook: ExcelJS.Workbook,
  tab: string,
  questions: string[],
  rows: unknown[][]
) {
  workbook.removeWorksheet(workbook.getWorksheet(tab)!.id)
  const sheet = workbook.addWorksheet(tab)
  sheet.addRow([
    'ID',
    'Start time',
    'Completion time',
    'Email',
    'Name',
    'Last modified time',
    ...questions
  ])
  rows.forEach((row, i) =>
    sheet.addRow([i + 1, '12/9/26 0:13:40', '12/9/26 0:14:38', 'anonymous', '', '', ...row])
  )
  return sheet
}

const headings = (sheet: ExcelJS.Worksheet) => (sheet.getRow(1).values as unknown[]).slice(1)

it('exports students without the form columns and reads a pasted interest form', () => {
  const exported = writeWorkspace(new ExcelJS.Workbook(), fixture())
  const students = exported.getWorksheet('JCIM Students')!
  expect(headings(students)).toEqual(['Student', 'School', 'Grade', 'Interests'])
  const alice = (students.getRow(2).values as unknown[]).slice(1)
  expect(alice).toHaveLength(4)
  expect(alice[0]).toBe('Alice')
  expect(alice[3]).toBe('Engineering, Finance')
  const workbook = writeWorkspace(new ExcelJS.Workbook(), emptyWorkspace())
  pasteForm(
    workbook,
    'JCIM Students',
    [
      'What is your name?',
      'What school do you attend?',
      'What grade are you in?',
      'Select all of your interests'
    ],
    [['Matthew', 'Mines', '17th', 'Computer Science;Education;']]
  )
  expect(readWorkbook(workbook).workspace.students.Matthew).toMatchObject({
    name: 'Matthew',
    school: 'Mines',
    grade: '17th',
    interests: ['Computer Science', 'Education']
  })
})

it('still reads student tabs exported with the blank form columns', () => {
  const workbook = writeWorkspace(new ExcelJS.Workbook(), emptyWorkspace())
  workbook.removeWorksheet(workbook.getWorksheet('JCIM Students')!.id)
  const students = workbook.addWorksheet('JCIM Students')
  students.addRow([
    'ID',
    'Start time',
    'Completion time',
    'Email',
    'Name',
    'Student',
    'School',
    'Grade',
    'Interests'
  ])
  students.addRow([1, '', '', '', '', 'Alice', 'Mines', '12', 'Engineering, Finance'])
  expect(readWorkbook(workbook).workspace.students.Alice.interests).toEqual([
    'Engineering',
    'Finance'
  ])
})

it('applies student excitement form ratings to the latest interview with that company', () => {
  const data = fixture()
  data.students.Matthew = Object.assign(new Student(), {
    name: 'Matthew',
    school: 'Mines',
    interests: []
  })
  data.employers.push({ ...data.employers[0], name: 'Tyler Tech', roles: [] })
  const workbook = writeWorkspace(new ExcelJS.Workbook(), data)
  expect(headings(workbook.getWorksheet('JCIM Excitement')!)).toEqual([
    'Student',
    'Employer',
    'How excited would you be to work this role?'
  ])
  const excitement = pasteForm(
    workbook,
    'JCIM Excitement',
    ['Your name', 'Company name', 'How excited would you be to work this role?'],
    [['matthew', 'tyler  tech', 5]]
  )
  const imported = readWorkbook(workbook).workspace
  expect(imported.students.Matthew.interviewResults).toMatchObject([
    { business: 'Tyler Tech', wave: 1, rank: 5 }
  ])
  // Exported ratings round trip through the excitement tab, without form columns.
  const reexported = writeWorkspace(new ExcelJS.Workbook(), imported)
  expect(
    (reexported.getWorksheet('JCIM Excitement')!.getRow(3).values as unknown[]).slice(1)
  ).toEqual(['Matthew', 'Tyler Tech', 5])
  expect(readWorkbook(reexported).workspace.students.Matthew.interviewResults).toMatchObject([
    { rank: 5 }
  ])
  excitement.addRow([2, '', '', '', '', '', 'Nobody', 'Tyler Tech', 4])
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Excitement.*row 3.*Nobody/)
})

it('applies employer feedback form rows to the interview in that wave', () => {
  const data = fixture()
  data.students.Matthew = Object.assign(new Student(), {
    name: 'Matthew',
    school: 'Mines',
    interests: []
  })
  data.employers.push({ ...data.employers[0], name: 'Tyler Tech', roles: [] })
  const workbook = writeWorkspace(new ExcelJS.Workbook(), data)
  expect(headings(workbook.getWorksheet('JCIM Employer Feedback')!)).toEqual([
    'Student',
    'Wave',
    'Employer',
    'Position',
    'Can the student get to the location',
    'Would you offer this student'
  ])
  const sheet = pasteForm(
    workbook,
    'JCIM Employer Feedback',
    [
      'Student Name',
      'Wave',
      'Employer',
      'Position student interviewed for',
      'Can the student get to the location',
      'Would you offer this student'
    ],
    [['matthew', 1, 'tyler tech', 'software engineer', 'Yes', 'Yes']]
  )
  const imported = readWorkbook(workbook).workspace
  expect(imported.students.Matthew.interviewResults).toMatchObject([
    {
      business: 'Tyler Tech',
      wave: 1,
      position: 'software engineer',
      employerTransport: true,
      employerAccept: true
    }
  ])
  const reexported = writeWorkspace(new ExcelJS.Workbook(), imported)
  const rows: unknown[][] = []
  reexported
    .getWorksheet('JCIM Employer Feedback')!
    .eachRow((row) => rows.push((row.values as unknown[]).slice(1)))
  expect(rows).toContainEqual(['Matthew', 1, 'Tyler Tech', 'software engineer', 'Yes', 'Yes'])
  expect(readWorkbook(reexported).workspace).toMatchObject(imported)
  sheet.addRow([2, '', '', '', '', '', 'matthew', 1, 'tyler tech', '', 'Sometimes', 'Yes'])
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Employer Feedback.*yes\/no/)
})

describe('standalone form exports', () => {
  const meta = ['12/9/2026 0:41', '12/9/2026 0:41', 'student@example.edu', 'Matthew Yamamoto']
  function formBook(headings: string[], ...rows: unknown[][]) {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow(['Id', 'Start time', 'Completion time', 'Email', 'Name', ...headings])
    rows.forEach((row, i) => sheet.addRow([i + 1, ...meta, ...row]))
    return workbook
  }

  it('adds interest form students to the current data without needing other tabs', () => {
    const current = fixture()
    const { workspace, warnings, merged } = readWorkbook(
      formBook(
        ['What is your name?', 'School', 'Grade', 'Areas of interest'],
        ['Matthew', 'Mines', '17th', 'Computer Science;Education;'],
        ['alice', 'Golden High', '12', 'Engineering']
      ),
      current
    )
    expect(merged).toBe(true)
    expect(workspace.employers).toEqual(current.employers)
    expect(workspace.students.Matthew).toMatchObject({
      school: 'Mines',
      interests: ['Computer Science', 'Education']
    })
    // An existing student is updated, keeping their interviews.
    expect(workspace.students.Alice).toMatchObject({ school: 'Golden High', grade: '12' })
    expect(workspace.students.Alice.interviewResults).toEqual(
      current.students.Alice.interviewResults
    )
    expect(warnings[0]).toMatch(/Added 2 student responses/)
  })

  it('reads a Microsoft Forms export that includes Last modified time', () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow([
      'ID',
      'Start time',
      'Completion time',
      'Email',
      'Name',
      'Last modified time',
      'What is your name?',
      'What school do you attend?',
      'What grade are you in?',
      'Select all of your interests'
    ])
    sheet.addRow([
      1,
      '12/9/26 0:13:40',
      '12/9/26 0:14:38',
      'anonymous',
      '',
      '',
      'Matthew',
      'Mines',
      '17th',
      'Computer Science;Education;'
    ])
    sheet.addRow([
      2,
      '12/9/26 0:58:36',
      '12/9/26 0:59:16',
      'anonymous',
      '',
      '',
      'bob',
      'mines',
      '12th',
      'Automotive;Hospitality;'
    ])
    sheet.addRow([
      3,
      '12/9/26 0:59:27',
      '12/9/26 0:59:43',
      'anonymous',
      '',
      '',
      'joe',
      'mines',
      '123th',
      'Computer Science;Business;'
    ])
    const { workspace, warnings } = readWorkbook(workbook, emptyWorkspace())
    expect(warnings).toEqual([
      'Added 3 student responses to the current data. Nothing else was changed.'
    ])
    expect(Object.keys(workspace.students)).toEqual(['Matthew', 'bob', 'joe'])
    expect(workspace.students.bob).toMatchObject({
      school: 'mines',
      grade: '12th',
      interests: ['Automotive', 'Hospitality']
    })
  })

  it('applies excitement and employer feedback forms and skips rows it cannot match', () => {
    const current = fixture()
    const feedback = readWorkbook(
      formBook(
        [
          'Student Name',
          'Wave',
          'Employer',
          'Position student interviewed for',
          'Can the student get to the location',
          'Would you offer this student'
        ],
        ['alice', 2, 'aero', 'Engineer', 'Yes', 'No'],
        ['Nobody', 1, 'Aero', '', 'Yes', 'Yes']
      ),
      current
    )
    expect(feedback.workspace.students.Alice.interviewResults.at(-1)).toMatchObject({
      business: 'Aero',
      wave: 2,
      employerTransport: true,
      employerAccept: false
    })
    expect(feedback.warnings).toHaveLength(2)
    expect(feedback.warnings[1]).toMatch(/Sheet1.*row 3.*Nobody.*skipped/)
    const rated = readWorkbook(
      formBook(
        ['Your name', 'Company name', 'How excited would you be to work this role?'],
        ['ALICE', 'Aero', 2]
      ),
      feedback.workspace
    ).workspace
    expect(rated.students.Alice.interviewResults.at(-1)).toMatchObject({ wave: 2, rank: 2 })
    expect(rated.matchingApproved).toBe(false)
  })

  it('still explains what to choose when a sheet is not a recognised form', () => {
    const workbook = new ExcelJS.Workbook()
    workbook.addWorksheet('Sheet1').addRow(['Something', 'Else'])
    expect(() => readWorkbook(workbook)).toThrow(/Found: “Sheet1”/)
  })
})

it('opens Microsoft Forms files that ExcelJS cannot read as written', async () => {
  const source = new ExcelJS.Workbook()
  source.addWorksheet('Sheet1').addRow(['ID', 'Start time'])
  const zip = await JSZip.loadAsync(await source.xlsx.writeBuffer())
  // Forms omits the cp: prefix in its document properties...
  zip.file(
    'docProps/core.xml',
    '<?xml version="1.0" encoding="utf-8"?><coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"><dc:creator></dc:creator><lastModifiedBy></lastModifiedBy></coreProperties>'
  )
  // ...and prefixes every spreadsheet element with x:.
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  for (const file of zip.file(/^xl\/.*\.xml$/)) {
    const xml = await file.async('string')
    if (!xml.includes(`xmlns="${main}"`)) continue
    zip.file(
      file.name,
      xml
        .replace(/<(\/?)(?![?!])([A-Za-z]+)([\s>/])/g, '<$1x:$2$3')
        .replace(`xmlns="${main}"`, `xmlns:x="${main}"`)
    )
  }
  // ...and links parts with absolute paths.
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
  zip.file('xl/_rels/workbook.xml.rels', rels.replace(/Target="(?!\/)/g, 'Target="/xl/'))
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  await expect(new ExcelJS.Workbook().xlsx.load(bytes as never)).rejects.toThrow()
  const workbook = await loadWorkbook(bytes)
  expect(workbook.getWorksheet('Sheet1')!.getCell('A1').text).toBe('ID')
  expect(workbook.getWorksheet('Sheet1')!.getCell('B1').text).toBe('Start time')
})

it('still reports files that are not workbooks at all', async () => {
  await expect(loadWorkbook(Buffer.from('not a zip'))).rejects.toThrow()
})
