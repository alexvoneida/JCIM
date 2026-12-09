import { expect, it } from 'vitest'
import { Student } from './student'
import { InterviewResult } from './interviewResult'
import { emptyWorkspace, type ScheduledInterview } from './workspace'
import {
  generateSchedule,
  scheduleConflict,
  scheduleIssues,
  scheduleSettings,
  roundAt,
  settingsError,
  suggestInterviews
} from './scheduling'

function fixture() {
  const data = emptyWorkspace()
  data.scheduleSettings = { start: '09:00', end: '11:00', durationMinutes: 20 }
  data.employers = ['Aero', 'Software'].map((name) => ({
    name,
    industry: '',
    capacity: 1,
    active: true
  }))
  for (const name of ['Alice', 'Bob', 'Cara', 'Dave']) {
    data.students[name] = Object.assign(new Student(), { name })
    data.students[name].interviewResults.push(
      new InterviewResult(name, '1', 'Aero', '', '', '', '', '0')
    )
  }
  return data
}
function interview(
  student: string,
  time: string,
  durationMinutes?: number,
  employer = 'Aero'
): ScheduledInterview {
  return { id: student + employer, student, employer, time, durationMinutes, round: 1 }
}

it('generates simultaneous interviews using company hours, duration, and concurrency rather than internship capacity', () => {
  const data = fixture()
  data.employers[0].scheduling = {
    start: '09:15',
    end: '10:00',
    durationMinutes: 15,
    parallelInterviews: 2
  }
  const schedule = generateSchedule(data)
  // Interviews start on the shared 20-minute round grid inside the company's hours.
  expect(schedule.map((i) => i.time)).toEqual(['09:20', '09:20', '09:40', '09:40'])
  expect(schedule.map((i) => i.round)).toEqual([2, 2, 3, 3])
  expect(schedule.map((i) => scheduleConflict(schedule, i, data))).toEqual(Array(4).fill(undefined))
})

it('still rejects a student in two companies at once when employers allow parallel interviews', () => {
  const data = fixture()
  data.employers[0].scheduling = { parallelInterviews: 3 }
  expect(
    scheduleConflict(
      [interview('Alice', '09:00')],
      interview('Alice', '09:10', 20, 'Software'),
      data
    )
  ).toContain('Alice is booked twice')
  expect(
    scheduleConflict([interview('Alice', '09:00')], interview('Bob', '09:00'), data)
  ).toBeUndefined()
})

it('uses actual simultaneous occupancy for a long interview spanning back-to-back shorter interviews', () => {
  const data = fixture()
  data.employers[0].scheduling = { parallelInterviews: 2 }
  const others = [
    interview('Bob', '09:00', 15),
    interview('Cara', '09:15', 15),
    interview('Dave', '09:30', 15)
  ]
  expect(scheduleConflict(others, interview('Alice', '09:00', 45), data)).toBeUndefined()
  others[1].time = '09:10'
  expect(scheduleConflict(others, interview('Alice', '09:00', 45), data)).toContain(
    'limit of 2 students at once'
  )
})

it('respects individual duration overrides and allows back-to-back interviews exactly at the end boundary', () => {
  const data = fixture()
  data.employers[0].scheduling = { end: '09:45', durationMinutes: 15 }
  const first = interview('Alice', '09:00', 30)
  expect(scheduleConflict([first], interview('Bob', '09:15'), data)).toContain('limit of 1 student')
  expect(scheduleConflict([first], interview('Bob', '09:30'), data)).toBeUndefined()
  expect(scheduleConflict([first], interview('Bob', '09:31'), data)).toContain(
    'outside this employer'
  )
})

it('fills mixed-length company interviews immediately after the student becomes free', () => {
  const data = fixture()
  data.students = { Alice: data.students.Alice }
  data.employers[1].scheduling = { durationMinutes: 30, end: '09:50' }
  data.students.Alice.interviewResults.push(
    new InterviewResult('Alice', '1', 'Software', '', '', '', '', '0')
  )
  expect(generateSchedule(data).map((i) => i.time)).toEqual(['09:00', '09:20'])
})

it('does not mutate the existing schedule when not all interviews fit', () => {
  const data = fixture()
  data.schedule = [interview('Alice', '09:00')]
  data.scheduleSettings!.end = '09:20'
  expect(() => generateSchedule(data)).toThrow(
    /Bob.*cannot fit.*existing schedule has not been changed/
  )
  expect(data.schedule).toEqual([interview('Alice', '09:00')])
})

it('flags kept interviews after hours, concurrency, or default lengths are changed', () => {
  const data = fixture()
  data.schedule = [interview('Alice', '09:00'), interview('Bob', '09:20')]
  data.scheduleSettings!.durationMinutes = 30
  expect(scheduleIssues(data)).toHaveLength(2)
  data.employers[0].scheduling = { parallelInterviews: 2 }
  expect(scheduleIssues(data)).toEqual([])
  data.employers[0].scheduling.start = '09:10'
  expect(scheduleIssues(data)[0].id).toBe('AliceAero')
  expect(scheduleIssues(data)[0].detail).toContain('outside this employer')
})

it('migrates old schedules without losing late interviews and rejects invalid windows or durations', () => {
  const data = fixture()
  delete data.scheduleSettings
  data.schedule = [interview('Alice', '18:00')]
  expect(scheduleSettings(data)).toEqual({ start: '09:00', end: '18:30', durationMinutes: 30 })
  expect(settingsError({ start: '11:00', end: '09:00', durationMinutes: 30 })).toContain(
    'later than the start'
  )
  expect(settingsError({ start: '09:00', end: '10:00', durationMinutes: 0 })).toContain(
    'whole number'
  )
  expect(settingsError({ start: '09:00', end: '09:15', durationMinutes: 30 })).toContain(
    'longer than the schedule window'
  )
})

it('pairs new students and a new employer by roles, industry, or general places, keeping existing interviews', () => {
  const data = emptyWorkspace()
  const student = (name: string, interests: string[]) =>
    Object.assign(new Student(), { name, school: 'Mines', interests })
  data.students.matthew = student('matthew', ['Computer Science', 'Education'])
  data.students.bob = student('bob', ['Automotive', 'Hospitality'])
  data.students.joe = student('joe', ['Computer Science', 'Business'])
  data.employers = [
    // Roles: only students with a matching interest tag.
    {
      name: 'Tyler Tech',
      industry: 'Technology',
      capacity: 2,
      active: true,
      roles: [{ title: 'Software engineer', capacity: 2, tags: ['computer science'] }]
    },
    // No roles: the industry decides.
    { name: 'Garage', industry: 'Automotive', capacity: 1, active: true },
    // Neither roles nor industry: general places take anyone.
    { name: 'Anywhere', industry: '', capacity: 1, active: true },
    { name: 'Closed', industry: '', capacity: 1, active: false }
  ]
  const { data: paired, added } = suggestInterviews(data)
  const pairs = (name: string) => paired.students[name].interviewResults.map((i) => i.business)
  expect(pairs('matthew')).toEqual(['Tyler Tech', 'Anywhere'])
  expect(pairs('bob')).toEqual(['Garage', 'Anywhere'])
  expect(pairs('joe')).toEqual(['Tyler Tech', 'Anywhere'])
  expect(added).toBe(6)
  expect(paired.students.joe.interviewResults[0]).toMatchObject({ wave: 1, rank: 0 })
  expect(data.students.joe.interviewResults).toEqual([])
  expect(generateSchedule(paired)).toHaveLength(6)

  // Running again adds nothing: everyone already has interviews.
  expect(suggestInterviews(paired).added).toBe(0)

  // A newly added employer gets every fitting student, but students who already
  // interview elsewhere are not paired with existing employers again.
  paired.employers.push({ name: 'Classroom', industry: 'Education', capacity: 1, active: true })
  const again = suggestInterviews(paired)
  expect(again.added).toBe(1)
  expect(again.data.students.matthew.interviewResults.at(-1)!.business).toBe('Classroom')
})

it('leaves tracker interviews alone when every employer and student already has one', () => {
  const data = fixture()
  data.employers[1].roles = [{ title: 'Developer', capacity: 1 }]
  data.students.Alice.interests = ['Developer']
  data.students.Alice.interviewResults.push(
    new InterviewResult('Alice', '1', 'Software', '', '', '', '', '0')
  )
  expect(suggestInterviews(data)).toEqual({ data, added: 0 })
})

it('numbers rounds by shared time slot, so every company is on the same round at once', () => {
  const data = emptyWorkspace()
  data.scheduleSettings = { start: '09:00', end: '11:00', durationMinutes: 30 }
  data.employers = [
    { name: 'Aero', industry: '', capacity: 1, active: true },
    // Shorter interviews still start on the round grid and end early.
    {
      name: 'Software',
      industry: '',
      capacity: 1,
      active: true,
      scheduling: { durationMinutes: 20 }
    }
  ]
  for (const name of ['Alice', 'Bob', 'Cara']) {
    data.students[name] = Object.assign(new Student(), { name })
    for (const employer of ['Aero', 'Software'])
      data.students[name].interviewResults.push(
        new InterviewResult(name, '1', employer, '', '', '', '', '0')
      )
  }
  const schedule = generateSchedule(data)
  expect(schedule).toHaveLength(6)
  for (const interview of schedule) {
    expect(['09:00', '09:30', '10:00']).toContain(interview.time)
    expect(interview.round).toBe(roundAt(data, interview.time))
  }
  // Round 1 is 9:00 for both companies, round 2 is 9:30, round 3 is 10:00.
  const byRound = (round: number) =>
    schedule
      .filter((i) => i.round === round)
      .map((i) => `${i.employer} ${i.time}`)
      .sort()
  expect(byRound(1)).toEqual(['Aero 09:00', 'Software 09:00'])
  expect(byRound(2)).toEqual(['Aero 09:30', 'Software 09:30'])
  expect(byRound(3)).toEqual(['Aero 10:00', 'Software 10:00'])
  expect(roundAt(data, '09:45')).toBe(2)
})

it('fits a student with an interview in every round by placing the busiest students first', () => {
  const data = emptyWorkspace()
  data.scheduleSettings = { start: '09:00', end: '10:30', durationMinutes: 30 }
  data.employers = ['A', 'B', 'C'].map((name) => ({
    name,
    industry: '',
    capacity: 1,
    active: true
  }))
  // Busy has all three rounds full. Two others each want A, which only seats one at a time.
  const add = (name: string, employers: string[]) => {
    data.students[name] = Object.assign(new Student(), { name })
    for (const e of employers)
      data.students[name].interviewResults.push(
        new InterviewResult(name, '1', e, '', '', '', '', '0')
      )
  }
  add('Ann', ['A'])
  add('Ben', ['A'])
  add('Busy', ['A', 'B', 'C'])
  const schedule = generateSchedule(data)
  expect(schedule).toHaveLength(5)
  expect(
    schedule
      .filter((i) => i.student === 'Busy')
      .map((i) => i.round)
      .sort()
  ).toEqual([1, 2, 3])
})
