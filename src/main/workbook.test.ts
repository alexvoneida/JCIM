// @vitest-environment node
import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'
import { emptyWorkspace } from '../shared/workspace'
import { Student } from '../shared/student'
import { InterviewResult } from '../shared/interviewResult'
import JSZip from 'jszip'
import { fileError, loadWorkbook, readWorkbook, writeWorkspace, WorkbookIssue } from './workbook'
import { validateXlsxPackage } from './xlsx-package'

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
  data.waves = [{ name: 'Wave 1', rounds: 3, schools: ['Lakewood High School'], students: [] }]
  data.schedule = [{ id: 'one', student: 'Alice', employer: 'Aero', wave: 'Wave 1', round: 1 }]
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
    const loaded = new ExcelJS.Workbook()
    await loaded.xlsx.load(await writeWorkspace(fixture()).xlsx.writeBuffer())
    const { workspace } = readWorkbook(loaded)
    expect(workspace).toMatchObject(fixture())
  })
  it('exports a workbook that Excel opens without repairing it', async () => {
    expect(await validateXlsxPackage(await writeWorkspace(fixture()).xlsx.writeBuffer())).toEqual(
      []
    )
  })
  it('writes a Read me tab and the seven JCIM tabs, never the imported tracker’s own tabs', async () => {
    const data = {
      ...fixture(),
      sourceName: 'tracker.xlsx',
      importedAt: '2026-10-01T15:00:00.000Z'
    }
    const loaded = new ExcelJS.Workbook()
    await loaded.xlsx.load(await writeWorkspace(data).xlsx.writeBuffer())
    expect(loaded.worksheets.map((s) => s.name)).toEqual([
      'Read me',
      'JCIM Students',
      'JCIM Employers',
      'JCIM Waves',
      'JCIM Feedback',
      'JCIM Schedule',
      'JCIM Matches',
      'JCIM Settings'
    ])
    expect(loaded.getWorksheet('Read me')!.getCell('B2').text).toContain('tracker.xlsx')
    expect(readWorkbook(loaded).workspace).toMatchObject(fixture())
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
    const workbook = writeWorkspace(fixture())
    workbook.getWorksheet('JCIM Employers')!.getCell('D2').value = 'No'
    expect(() => readWorkbook(workbook)).toThrow(/schedules inactive employer/)
    workbook.getWorksheet('JCIM Schedule')!.spliceRows(2, 1)
    expect(() => readWorkbook(workbook)).toThrow(/placement.*not valid/)
  })
  it('rejects missing native tabs and invalid employer capacity', () => {
    const workbook = writeWorkspace(fixture())
    workbook.getWorksheet('JCIM Employers')!.getCell('C2').value = -1
    expect(() => readWorkbook(workbook)).toThrow(/JCIM Employers.*C2.*capacity/)
    workbook.removeWorksheet('JCIM Employers')
    expect(() => readWorkbook(workbook)).toThrow(/Required tab.*JCIM Employers/)
  })
  it('rejects an employer over its round limit and a student booked twice in one round', () => {
    const data = fixture()
    data.students.Bob = Object.assign(new Student(), { name: 'Bob' })
    data.employers[0].scheduling = { studentsPerRound: 1 }
    const workbook = writeWorkspace(data)
    const schedule = workbook.getWorksheet('JCIM Schedule')!
    schedule.addRow(['two', 'Bob', 'Aero', 'Wave 1', 1])
    expect(() => readWorkbook(workbook)).toThrow(
      /JCIM Schedule.*row 2.*Aero already has 1 student in Wave 1 round 1/
    )
    schedule.spliceRows(3, 1)
    workbook.getWorksheet('JCIM Employers')!.getCell('D3').value = 'Yes'
    schedule.addRow(['two', 'Alice', 'Paused', 'Wave 1', 1])
    expect(() => readWorkbook(workbook)).toThrow(/JCIM Schedule.*row 2.*Alice is booked twice/)
  })
  it('describes filesystem failures with specific next steps', () => {
    expect(fileError(new Error('ENOSPC: no space left'), 'export', '/backup.xlsx').fix).toContain(
      'disk space'
    )
    expect(fileError(new Error('ENOENT: folder missing'), 'export', '/backup.xlsx').fix).toContain(
      'destination folder'
    )
    expect(fileError(new Error('EPERM: file locked'), 'export', '/backup.xlsx').fix).toContain(
      'Close the file'
    )
  })
})

it('round trips students per round, wave placements, and rounds', async () => {
  const data = fixture()
  data.employers[0].scheduling = { studentsPerRound: 2 }
  data.waves = [
    { name: 'Wave 1', rounds: 4, schools: ['Lakewood High School'], students: ['Bob'] },
    { name: 'Wave 2', rounds: 2, schools: [], students: [] }
  ]
  data.students.Bob = Object.assign(new Student(), { name: 'Bob', school: '', interests: [] })
  data.schedule.push({ id: 'two', student: 'Bob', employer: 'Aero', wave: 'Wave 2', round: 2 })
  const exported = writeWorkspace(data)
  const loaded = new ExcelJS.Workbook()
  await loaded.xlsx.load(await exported.xlsx.writeBuffer())
  expect(readWorkbook(loaded).workspace).toMatchObject(data)
  expect(loaded.getWorksheet('JCIM Employers')!.getCell('E2').value).toBe(2)
  expect(loaded.getWorksheet('JCIM Waves')!.getCell('C2').value).toBe('Lakewood High School')
  expect(loaded.getWorksheet('JCIM Waves')!.getCell('D2').value).toBe('Bob')
  expect(loaded.getWorksheet('JCIM Schedule')!.getCell('D3').value).toBe('Wave 2')
  // A student cannot interview with two employers in the same round of a wave.
  loaded.getWorksheet('JCIM Employers')!.getCell('D3').value = 'Yes'
  loaded.getWorksheet('JCIM Schedule')!.addRow(['three', 'Alice', 'Paused', 'Wave 1', 1])
  expect(() => readWorkbook(loaded)).toThrow(/JCIM Schedule.*row 2.*Alice is booked twice/)
})

it('converts older exports with interview times into waves and rounds', () => {
  const data = fixture()
  data.students.Bob = Object.assign(new Student(), { name: 'Bob', school: '', interests: [] })
  const workbook = writeWorkspace(data)
  workbook.removeWorksheet(workbook.getWorksheet('JCIM Waves')!.id)
  workbook
    .getWorksheet('JCIM Employers')!
    .spliceColumns(
      5,
      2,
      ['Interview start', '09:00', ''],
      ['Interview end', '12:00', ''],
      ['Interview minutes', 30, ''],
      ['Students at once', 2, ''],
      ['Roles', '', '']
    )
  const schedule = workbook.getWorksheet('JCIM Schedule')!
  schedule.addRow(['two', 'Bob', 'Aero', 'Wave 1', 1])
  schedule.spliceColumns(
    4,
    2,
    ['Time', '09:30', '09:00'],
    ['Round', 1, 1],
    ['Interview minutes', '', 15]
  )
  const settings = workbook.getWorksheet('JCIM Settings')!
  settings.getCell('B2').value = '1'
  settings.addRows([
    ['Schedule start', '09:00'],
    ['Schedule end', '12:00'],
    ['Default interview minutes', 30]
  ])
  const imported = readWorkbook(workbook).workspace
  expect(imported.waves).toEqual([{ name: 'Wave 1', rounds: 3, schools: [], students: [] }])
  expect(imported.schedule).toEqual([
    { id: 'one', student: 'Alice', employer: 'Aero', wave: 'Wave 1', round: 2 },
    { id: 'two', student: 'Bob', employer: 'Aero', wave: 'Wave 1', round: 1 }
  ])
  expect(imported.employers[0].scheduling).toEqual({ studentsPerRound: 2 })
  expect(imported.employers[1].scheduling).toBeUndefined()
})

it('gives precise worksheet locations for invalid limits, rounds, waves, and unknown headings', () => {
  const workbook = writeWorkspace(fixture())
  const employers = workbook.getWorksheet('JCIM Employers')!
  employers.getCell('E2').value = 0
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Employers.*E2.*students per round/)
  employers.getCell('E2').value = 2
  const schedule = workbook.getWorksheet('JCIM Schedule')!
  schedule.getCell('E2').value = 5
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Schedule.*row 2.*Wave 1 has 3 rounds/)
  schedule.getCell('E2').value = 1
  schedule.getCell('D2').value = 'Wave 9'
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Schedule.*row 2.*Wave 9.*missing/)
  schedule.getCell('D2').value = 'Wave 1'
  const waves = workbook.getWorksheet('JCIM Waves')!
  waves.getCell('B2').value = 0
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Waves.*B2.*rounds/)
  waves.getCell('B2').value = 3
  waves.getCell('D2').value = 'Nobody'
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Waves.*row 2.*Nobody/)
  waves.getCell('D2').value = ''
  employers.getCell('F1').value = 'Rolls'
  expect(() => readWorkbook(workbook)).toThrow(/JCIM Employers.*F1.*Rolls/)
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
  expect(() => writeWorkspace(data)).toThrow(/placement.*not valid/)
})

it('round trips the shared industry bank including options no longer assigned to anyone', async () => {
  const data = fixture()
  data.industries = ['Renewable energy', 'Architecture']
  const exported = writeWorkspace(data)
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
  const exported = writeWorkspace(data)
  const loaded = new ExcelJS.Workbook()
  await loaded.xlsx.load(await exported.xlsx.writeBuffer())
  expect(loaded.getWorksheet('JCIM Employers')!.getCell('F2').value).toBe(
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

describe('Microsoft Forms responses', () => {
  const interestQuestions = [
    'What is your name?',
    'What school do you attend?',
    'What grade are you in?',
    'Select all of your interests'
  ]
  const excitementQuestions = [
    'Your name',
    'Company name',
    'How excited would you be to work this role?'
  ]
  const employerQuestions = [
    'Student Name',
    'Wave',
    'Employer',
    'Position student interviewed for',
    'Can the student get to the location',
    'Would you offer this student'
  ]
  // A response export as Forms writes it: metadata columns, then one column per question.
  // Times are Excel date serials, one minute apart in row order.
  function formBook(questions: string[], ...answers: unknown[][]) {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow([
      'ID',
      'Start time',
      'Completion time',
      'Email',
      'Name',
      'Last modified time',
      ...questions
    ])
    answers.forEach((row, i) =>
      sheet.addRow([i + 1, 46365.8 + i / 1440, 46365.81 + i / 1440, 'anonymous', '', '', ...row])
    )
    return workbook
  }

  it('adds new students and updates existing ones without touching anything else', () => {
    const current = fixture()
    const { workspace, warnings, merged } = readWorkbook(
      formBook(
        interestQuestions,
        ['Matthew', 'Mines', '11th', 'Computer Science;Education;'],
        ['  alice ', '', '12th', 'Engineering;']
      ),
      current
    )
    expect(merged).toBe(true)
    expect(warnings).toEqual([
      'Student Interest form (“Sheet1”): 1 new student, 1 update.',
      'Not on the approved schedule: Matthew. Edit the schedule to add them.',
      'The matching was cleared because these responses change it. Generate it again.'
    ])
    expect(workspace.students.Matthew).toMatchObject({
      name: 'Matthew',
      school: 'Mines',
      grade: '11th',
      interests: ['Computer Science', 'Education']
    })
    // A blank answer keeps the recorded school, and Alice keeps her interviews.
    expect(workspace.students.Alice).toMatchObject({
      school: 'Lakewood High School',
      grade: '12th',
      interests: ['Engineering']
    })
    expect(workspace.students.Alice.interviewResults).toEqual(
      current.students.Alice.interviewResults
    )
    expect(workspace.employers).toEqual(current.employers)
    expect(workspace.schedule).toEqual(current.schedule)
    // Alice's interests changed, which can change who she may be placed with.
    expect(workspace.placements).toEqual([])
    expect(workspace.matchingApproved).toBe(false)
  })

  it('imports the interest form into an empty workspace and notes students missing from an approved schedule', () => {
    expect(
      Object.keys(
        readWorkbook(formBook(interestQuestions, ['Matthew', 'Mines', '', 'Business'])).workspace
          .students
      )
    ).toEqual(['Matthew'])
    const { warnings } = readWorkbook(
      formBook(interestQuestions, ['Matthew', 'Mines', '', 'Business']),
      fixture()
    )
    expect(warnings[1]).toMatch(/Not on the approved schedule: Matthew/)
  })

  it('applies employer answers to the interview in that wave, by number or wave name', () => {
    const current = fixture()
    const { workspace, warnings } = readWorkbook(
      formBook(employerQuestions, ['ALICE', '1', 'aero', 'Barista', 'No', 'Maybe']),
      current
    )
    expect(warnings).toEqual([
      'Employer post interview form (“Sheet1”): 1 response applied.',
      'The matching was cleared because these responses change it. Generate it again.'
    ])
    expect(workspace.students.Alice.interviewResults[0]).toMatchObject({
      position: 'Barista',
      employerTransport: false,
      employerAccept: undefined,
      // Answers the form does not ask about are kept.
      employerSkills: true,
      rank: 5
    })
    expect(workspace).toMatchObject({ placements: [], autoPlacements: [], matchingApproved: false })
    const byName = readWorkbook(
      formBook(employerQuestions, ['Alice', 'Wave 1', 'Aero', '', 'Yes', 'No']),
      current
    ).workspace.students.Alice.interviewResults[0]
    expect(byName).toMatchObject({ position: 'Engineer', employerAccept: false })
  })

  it('skips employer rows it cannot use and says exactly why', () => {
    const current = fixture()
    const { workspace, warnings } = readWorkbook(
      formBook(
        employerQuestions,
        ['Nobody', 1, 'Aero', '', 'Yes', 'Yes'],
        ['Alice', 1, 'Unknown Co', '', 'Yes', 'Yes'],
        ['Alice', 2, 'Aero', '', 'Yes', 'Yes'],
        ['Alice', 'second', 'Aero', '', 'Yes', 'Yes'],
        ['Alice', 1, 'Aero', 'Barista', 'Yes', 'Sometimes']
      ),
      current
    )
    expect(warnings[0]).toBe(
      'Employer post interview form (“Sheet1”): 0 responses applied, 5 rows skipped.'
    )
    expect(warnings.slice(1)).toEqual([
      expect.stringMatching(
        /^“Sheet1”, row 2: student “Nobody” is not on the Students page\. The row was skipped\./
      ),
      expect.stringMatching(
        /^“Sheet1”, row 3: employer “Unknown Co” is not on the Employers page\./
      ),
      expect.stringMatching(
        /^“Sheet1”, row 4: Alice has no wave 2 interview with Aero on record\./
      ),
      expect.stringMatching(/^“Sheet1”, cell H5: wave is “second”\..*“Wave 1”/),
      expect.stringMatching(
        /^“Sheet1”, cell L6, contains “sometimes” instead of a yes\/no answer\./
      )
    ])
    // The row with an invalid answer changed nothing, not even its valid position.
    expect(workspace.students.Alice.interviewResults).toEqual(
      current.students.Alice.interviewResults
    )
    expect(workspace.placements).toEqual(current.placements)
    expect(workspace.matchingApproved).toBe(true)
  })

  it('rates the latest interview with the company, and the last saved response wins', () => {
    const current = fixture()
    const later = new InterviewResult('Alice', '2', 'Aero', '', '', '', '', '0')
    current.students.Alice.interviewResults.push(later)
    const workbook = formBook(excitementQuestions, ['alice', 'Aero', 2], ['Alice', 'AERO', 4])
    // Response 1 was edited after response 2 was submitted.
    workbook.getWorksheet('Sheet1')!.getCell('F2').value = 46365.9
    const { workspace, warnings } = readWorkbook(workbook, current)
    expect(warnings[0]).toBe('Student Excitement form (“Sheet1”): 2 responses applied.')
    expect(workspace.students.Alice.interviewResults.map((i) => i.rank)).toEqual([5, 2])
  })

  it('skips excitement rows with an invalid rating or no interview on record', () => {
    const current = fixture()
    current.employers[1].active = true
    const { workspace, warnings } = readWorkbook(
      formBook(excitementQuestions, ['Alice', 'Aero', 7], ['Alice', 'Paused', 3]),
      current
    )
    expect(warnings.slice(1)).toEqual([
      expect.stringMatching(
        /cell I2: excitement rating is “7”\..*Enter a whole number from 1 to 5/
      ),
      expect.stringMatching(/row 3: Alice has no interview with Paused on record\./)
    ])
    expect(workspace).toEqual({ ...current, industries: workspace.industries })
  })

  it('leaves the matching alone when a re-imported form changes nothing', () => {
    const current = fixture()
    const { workspace, warnings } = readWorkbook(
      formBook(excitementQuestions, ['Alice', 'Aero', 5]),
      current
    )
    expect(warnings).toEqual(['Student Excitement form (“Sheet1”): 1 response applied.'])
    expect(workspace.placements).toEqual(current.placements)
    expect(workspace.matchingApproved).toBe(true)
  })

  it('builds students, employers, and interviews from excitement responses on a blank workspace', () => {
    const { workspace, warnings } = readWorkbook(
      formBook(
        excitementQuestions,
        ['Alex Voneida', 'Tyler Tech', 5],
        ['alex voneida', 'Summit Motors', 3],
        ['Sam', 'TYLER TECH', 4],
        ['Sam', 'Summit Motors', 9]
      )
    )
    expect(warnings).toEqual([
      'Student Excitement form (“Sheet1”): 3 responses applied (2 new students, 2 new employers, 3 new interviews), 1 row skipped.',
      'New employers have no industry or capacity yet: Tyler Tech, Summit Motors. Set their internship places on the Employers page before matching.',
      expect.stringMatching(/cell I5: excitement rating is “9”/)
    ])
    expect(workspace.employers).toEqual([
      { name: 'Tyler Tech', industry: '', capacity: 0, active: true },
      { name: 'Summit Motors', industry: '', capacity: 0, active: true }
    ])
    expect(workspace.students['Alex Voneida'].interviewResults).toMatchObject([
      { business: 'Tyler Tech', wave: 1, rank: 5 },
      { business: 'Summit Motors', wave: 1, rank: 3 }
    ])
    expect(workspace.students.Sam.interviewResults).toMatchObject([
      { business: 'Tyler Tech', rank: 4 }
    ])
    // The employer form can follow, now that the interviews exist.
    const answered = readWorkbook(
      formBook(employerQuestions, ['Sam', 1, 'Tyler Tech', 'Barista', 'Yes', 'Yes']),
      workspace
    ).workspace
    expect(answered.students.Sam.interviewResults[0]).toMatchObject({
      position: 'Barista',
      employerAccept: true
    })
  })

  it('checks names against lists that already have entries, and builds only the empty ones', () => {
    const current = readWorkbook(
      formBook(interestQuestions, ['Matthew', 'North High', '11th', 'Business'])
    ).workspace
    current.waves = [
      { name: 'South', rounds: 3, schools: [], students: [] },
      { name: 'North', rounds: 3, schools: ['North High'], students: [] }
    ]
    const { workspace, warnings } = readWorkbook(
      formBook(excitementQuestions, ['matthew', 'Tyler Tech', 4], ['Mathew', 'Tyler Tech', 2]),
      current
    )
    // Matthew's school is in the second wave.
    expect(workspace.students.Matthew.interviewResults).toMatchObject([
      { business: 'Tyler Tech', wave: 2, rank: 4 }
    ])
    // A misspelled student is not created, and the row adds nothing.
    expect(Object.keys(workspace.students)).toEqual(['Matthew'])
    expect(warnings).toContainEqual(
      expect.stringMatching(/row 3: student “Mathew” is not on the Students page/)
    )
    // Now that employers and interviews exist, an unknown company is a typo, not a new employer.
    const later = readWorkbook(
      formBook(excitementQuestions, ['Matthew', 'Tyler Tek', 4]),
      workspace
    )
    expect(later.workspace.employers.map((e) => e.name)).toEqual(['Tyler Tech'])
    expect(later.warnings[1]).toMatch(/employer “Tyler Tek” is not on the Employers page/)
  })

  it('adds an employer list to the current data instead of replacing it', async () => {
    const current = fixture()
    const list = emptyWorkspace()
    list.employers = [
      { name: 'Tyler Tech', industry: 'Computer Science', capacity: 4, active: true },
      { name: 'AERO', industry: 'Aerospace', capacity: 1, active: false }
    ]
    const loaded = new ExcelJS.Workbook()
    await loaded.xlsx.load(await writeWorkspace(list).xlsx.writeBuffer())
    const { workspace, warnings, merged } = readWorkbook(loaded, current)
    expect(merged).toBe(true)
    expect(workspace.students).toEqual(current.students)
    // Aero keeps the workspace's spelling, which its interviews refer to.
    expect(workspace.employers.map((e) => [e.name, e.active])).toEqual([
      ['Aero', false],
      ['Paused', false],
      ['Tyler Tech', true]
    ])
    // Turning Aero off takes its interview off the schedule, as it does in the app.
    expect(workspace).toMatchObject({
      schedule: [],
      scheduleApproved: false,
      placements: [],
      matchingApproved: false
    })
    expect(warnings).toEqual([
      'Employer list: 1 new employer, 1 update. Students, feedback, and the schedule were kept.',
      '1 interview with inactive employers left the schedule.',
      'The matching was cleared because employers changed. Generate it again.'
    ])
    // On a blank workspace the list simply becomes the data.
    expect(readWorkbook(loaded).merged).toBeUndefined()
  })

  it('explains what to import first, and what a form export is missing', () => {
    expect(() =>
      readWorkbook(formBook(employerQuestions, ['Alice', 1, 'Aero', '', 'Yes', 'Yes']))
    ).toThrow(/Employer post interview form export, but there are no interviews/)
    expect(() =>
      readWorkbook(
        formBook(
          employerQuestions.filter((q) => q !== 'Wave'),
          []
        ),
        fixture()
      )
    ).toThrow(/Employer post interview form export, but it has no “Wave” column/)
    const other = new ExcelJS.Workbook()
    other.addWorksheet('Sheet1').addRow(['Something', 'Else'])
    expect(() => readWorkbook(other)).toThrow(/Found: “Sheet1”/)
  })
})

it('opens Microsoft Forms exports that ExcelJS cannot read as written', async () => {
  const source = new ExcelJS.Workbook()
  source.addWorksheet('Sheet1').addRow(['ID', 'Start time'])
  const zip = await JSZip.loadAsync(await source.xlsx.writeBuffer())
  // Forms omits the cp: prefix in its document properties...
  zip.file(
    'docProps/core.xml',
    '<?xml version="1.0" encoding="utf-8"?><coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"><dc:creator></dc:creator><lastModifiedBy></lastModifiedBy></coreProperties>'
  )
  // ...prefixes every spreadsheet element with x:...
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
  // ...and links some parts with absolute paths.
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
  zip.file('xl/_rels/workbook.xml.rels', rels.replace(/Target="(?!\/)/g, 'Target="/xl/'))
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  await expect(new ExcelJS.Workbook().xlsx.load(bytes as never)).rejects.toThrow()
  const workbook = await loadWorkbook(bytes)
  expect(workbook.getWorksheet('Sheet1')!.getCell('B1').text).toBe('Start time')
})

it('still reports files that are not workbooks at all', async () => {
  await expect(loadWorkbook(Buffer.from('not a zip'))).rejects.toThrow()
})
