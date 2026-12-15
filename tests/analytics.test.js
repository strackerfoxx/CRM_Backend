import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  setPrismaClientForTesting,
  parseDateRange,
  calculatePreviousPeriod,
  calculateMetricComparison,
  mergeAndClipBlockedIntervals,
  getOverviewData,
  getAppointmentsOverTimeData,
  getTopServicesData,
  getEmployeeAnalyticsData,
  getClientsAnalyticsData,
  getDemandAnalyticsData,
} from '../services/analyticsService.js';
import * as analyticsController from '../controllers/analyticsController.js';

describe('Analytics Unit & Integration Tests', () => {

  describe('Utility & Validation Functions', () => {
    test('parseDateRange defaults to last 30 days if omitted', () => {
      const { startDate, endDate } = parseDateRange(undefined, undefined, 'UTC');
      assert.ok(startDate instanceof Date);
      assert.ok(endDate instanceof Date);
      assert.ok(startDate < endDate);
      const diffMs = endDate.getTime() - startDate.getTime();
      const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
      assert.equal(diffDays, 30);
    });

    test('parseDateRange handles non-UTC timezone boundaries correctly', () => {
      const { startDate, endDate } = parseDateRange('2025-01-01', '2025-01-31', 'America/Santiago');
      assert.ok(startDate instanceof Date);
      assert.ok(endDate instanceof Date);
      assert.ok(startDate < endDate);
    });

    test('parseDateRange throws INVALID_TIMEZONE for invalid timezone', () => {
      assert.throws(
        () => parseDateRange('2025-01-01', '2025-01-31', 'Invalid/Timezone'),
        (err) => err.code === 'INVALID_TIMEZONE'
      );
    });

    test('parseDateRange throws INVALID_DATES if startDate > endDate', () => {
      assert.throws(
        () => parseDateRange('2025-02-01', '2025-01-01', 'UTC'),
        (err) => err.code === 'INVALID_DATES' && err.message.includes('startDate cannot be after endDate')
      );
    });

    test('parseDateRange throws INVALID_DATES for malformed date', () => {
      assert.throws(
        () => parseDateRange('invalid-date', '2025-01-01', 'UTC'),
        (err) => err.code === 'INVALID_DATES'
      );
    });

    test('parseDateRange throws DATE_RANGE_EXCEEDED when date range exceeds maxDays', () => {
      assert.throws(
        () => parseDateRange('2023-01-01', '2025-01-01', 'UTC', 366),
        (err) => err.code === 'DATE_RANGE_EXCEEDED'
      );
    });

    test('calculatePreviousPeriod returns period of identical duration', () => {
      const start = new Date('2025-01-01T00:00:00.000Z');
      const end = new Date('2025-01-31T23:59:59.999Z');
      const { prevStartDate, prevEndDate } = calculatePreviousPeriod(start, end);

      const currDuration = end.getTime() - start.getTime();
      const prevDuration = prevEndDate.getTime() - prevStartDate.getTime();
      assert.equal(prevDuration, currDuration);
      assert.equal(prevEndDate.getTime(), start.getTime() - 1);
    });

    test('calculateMetricComparison calculates absolute and percentage change correctly', () => {
      const res = calculateMetricComparison(150, 100);
      assert.deepEqual(res, {
        current: 150,
        previous: 100,
        change: 50,
        percentageChange: 50,
      });

      const zeroPrev = calculateMetricComparison(50, 0);
      assert.deepEqual(zeroPrev, {
        current: 50,
        previous: 0,
        change: 50,
        percentageChange: null,
      });
    });

    test('mergeAndClipBlockedIntervals correctly merges overlapping/adjacent blocked intervals and clips to schedule', () => {
      const schedStart = 9 * 60; // 09:00 = 540
      const schedEnd = 17 * 60;   // 17:00 = 1020

      // Blocks: 08:00-10:00, 10:00-12:00, 11:00-13:00, 18:00-19:00
      const dayBlocks = [
        { start: '08:00', end: '10:00' }, // clipped to 09:00-10:00 (60 mins)
        { start: '10:00', end: '12:00' }, // 10:00-12:00 (120 mins)
        { start: '11:00', end: '13:00' }, // overlaps with previous -> merges to 09:00-13:00 (240 mins)
        { start: '18:00', end: '19:00' }, // outside schedule -> clipped out (0 mins)
      ];

      const blockedMins = mergeAndClipBlockedIntervals(dayBlocks, schedStart, schedEnd);
      assert.equal(blockedMins, 240); // 09:00 to 13:00 = 4 hours = 240 mins
    });
  });

  describe('Overview Analytics (getOverviewData)', () => {
    test('calculates today appointments, completed, new clients, cancellation rates and previous period comparison with range-scoped candidate queries', async () => {
      const mockPrisma = {
        appointment: {
          count: async ({ where }) => {
            if (where.date && where.status && where.status.in) return 4;
            return 0;
          },
          groupBy: async ({ by, where }) => {
            if (by[0] === 'status') {
              const isCurrent = where.date.gte.toISOString().startsWith('2025-01-01');
              return isCurrent
                ? [
                  { status: 'COMPLETED', _count: { _all: 20 } },
                  { status: 'CANCELED', _count: { _all: 2 } },
                  { status: 'SCHEDULED', _count: { _all: 5 } },
                  { status: 'CONFIRMED', _count: { _all: 3 } },
                ]
                : [
                  { status: 'COMPLETED', _count: { _all: 10 } },
                  { status: 'CANCELED', _count: { _all: 5 } },
                  { status: 'SCHEDULED', _count: { _all: 2 } },
                  { status: 'CONFIRMED', _count: { _all: 3 } },
                ];
            }
            if (where.date?.gte && where.date?.lte) {
              if (where.date.gte.toISOString().startsWith('2025-01-01')) {
                return [{ businessClientId: 'client-curr-new' }, { businessClientId: 'client-existing' }];
              } else {
                return [{ businessClientId: 'client-prev-new' }];
              }
            }
            if (where.date?.lt) {
              if (where.businessClientId?.in?.includes('client-existing')) {
                return [{ businessClientId: 'client-existing' }];
              }
              return [];
            }
            return [];
          },
          aggregate: async ({ where }) => ({
            _sum: { amount: where.date.gte.toISOString().startsWith('2025-01-01') ? 1000 : 500 },
          }),
        },
      };

      setPrismaClientForTesting(mockPrisma);

      const res = await getOverviewData('biz-123', {
        startDate: '2025-01-01',
        endDate: '2025-01-31',
        timezone: 'UTC',
      });

      assert.equal(res.todaysAppointments, 4);
      assert.deepEqual(res.completedAppointments, {
        current: 20,
        previous: 10,
        change: 10,
        percentageChange: 100,
      });
      assert.deepEqual(res.newClients, {
        current: 1, // client-curr-new is new, client-existing had prior appointments
        previous: 1,
        change: 0,
        percentageChange: 0,
      });
      assert.deepEqual(res.returningClients, { current: 1, previous: 0, change: 1, percentageChange: null });
      assert.equal(res.totalUniqueClients.current, 2);
      assert.equal(res.totalAppointments.current, 30);
      assert.equal(res.scheduledAppointments.current, 5);
      assert.equal(res.confirmedAppointments.current, 3);
      assert.equal(res.completedAppointmentsCount.current, 20);
      assert.equal(res.canceledAppointments.current, 2);
      assert.equal(res.cancellationRate.current, 6.67);
      assert.equal(res.cancellationRate.previous, 25);
      assert.equal(res.completedAppointmentValue.current, 1000);
      assert.equal(res.averageCompletedAppointmentValue.current, 50);
      assert.equal(res.revenueAvailable, true);
      assert.equal(res.revenueSource, 'completed_appointments');
      assert.equal(res.totalRevenue.current, 1000);
      assert.equal(res.averageTicket.current, 50);
      assert.match(res.revenueDisclaimer, /No representa ingresos cobrados/);
      assert.equal(res.noShowAvailable, false);
    });

    test('ignores clients with canceled appointments only for new client metric', async () => {
      const mockPrisma = {
        appointment: {
          count: async () => 0,
          groupBy: async ({ by, where }) => {
            if (by[0] === 'status') return [];
            assert.deepEqual(where.status, { not: 'CANCELED' });
            return [];
          },
          aggregate: async () => ({ _sum: { amount: null } }),
        },
      };

      setPrismaClientForTesting(mockPrisma);

      const res = await getOverviewData('biz-123', {
        startDate: '2025-01-01',
        endDate: '2025-01-31',
        timezone: 'UTC',
      });

      assert.equal(res.newClients.current, 0);
      assert.equal(res.newClients.previous, 0);
    });
  });

  describe('Appointments Over Time (getAppointmentsOverTimeData)', () => {
    test('returns continuous date buckets with daily, weekly or monthly intervals', async () => {
      const mockAppointments = [
        { date: new Date('2025-01-01T10:00:00Z'), status: 'COMPLETED', businessClientId: 'new-client', amount: 500 },
        { date: new Date('2025-01-01T14:00:00Z'), status: 'SCHEDULED', businessClientId: 'returning-client', amount: 0 },
        { date: new Date('2025-01-02T09:00:00Z'), status: 'CANCELED', businessClientId: 'canceled-client', amount: 250 },
      ];

      const mockPrisma = {
        appointment: {
          findMany: async () => mockAppointments,
          groupBy: async () => [
            { businessClientId: 'new-client', _min: { date: new Date('2025-01-01T10:00:00Z') } },
            { businessClientId: 'returning-client', _min: { date: new Date('2024-12-20T10:00:00Z') } },
          ],
        },
      };

      setPrismaClientForTesting(mockPrisma);

      const res = await getAppointmentsOverTimeData('biz-123', {
        startDate: '2025-01-01',
        endDate: '2025-01-03',
        interval: 'day',
        timezone: 'UTC',
      });

      assert.equal(res.length, 3);
      assert.deepEqual(res[0], {
        date: '2025-01-01',
        completed: 1,
        pending: 1,
        canceled: 0,
        total: 2,
        completedAppointments: 1,
        canceledAppointments: 0,
        pendingAppointments: 1,
        completedAppointmentValue: 500,
        revenue: null,
        revenueAvailable: false,
        newClients: 1,
        returningClients: 1,
      });
      assert.equal(res[1].canceledAppointments, 1);
      assert.equal(res[1].newClients, 0);
      assert.equal(res[2].total, 0);
    });

    test('throws DATE_RANGE_EXCEEDED if date range exceeds 366 days', async () => {
      await assert.rejects(
        async () => getAppointmentsOverTimeData('biz-123', { startDate: '2023-01-01', endDate: '2025-01-01' }),
        (err) => err.code === 'DATE_RANGE_EXCEEDED'
      );
    });

    test('throws INVALID_INTERVAL for unsupported interval parameter', async () => {
      await assert.rejects(
        async () => getAppointmentsOverTimeData('biz-123', { interval: 'hourly' }),
        (err) => err.code === 'INVALID_INTERVAL'
      );
    });
  });

  describe('Top Services (getTopServicesData)', () => {
    test('aggregates non-canceled bookings by service and enforces business isolation', async () => {
      const mockAppointmentServices = [
        { appointment: { status: 'COMPLETED' }, service: { id: 'srv-1', name: 'Haircut', businessId: 'biz-123' } },
        { appointment: { status: 'COMPLETED' }, service: { id: 'srv-1', name: 'Haircut', businessId: 'biz-123' } },
        { appointment: { status: 'CANCELED' }, service: { id: 'srv-1', name: 'Haircut', businessId: 'biz-123' } },
        { appointment: { status: 'SCHEDULED' }, service: { id: 'srv-2', name: 'Shave', businessId: 'biz-123' } },
        { appointment: { status: 'COMPLETED' }, service: { id: 'srv-3', name: 'Other Business Service', businessId: 'biz-OTHER' } },
      ];

      const mockPrisma = {
        appointmentService: {
          findMany: async ({ where }) => (
            where.appointment.date.gte.toISOString().startsWith('2025-01-01')
              ? mockAppointmentServices
              : []
          ),
        },
      };

      setPrismaClientForTesting(mockPrisma);

      const res = await getTopServicesData('biz-123', {
        startDate: '2025-01-01',
        endDate: '2025-01-31',
        limit: 5,
        timezone: 'UTC',
      });

      assert.equal(res.length, 2);
      assert.equal(res[0].serviceId, 'srv-1');
      assert.equal(res[0].bookings, 2);
      assert.equal(res[0].completedBookings, 2);
      assert.equal(res[0].canceledBookings, 1);
      assert.equal(res[0].percentage, 66.67);
      assert.equal(res[0].bookingComparison.percentageChange, null);
      assert.equal(res[1].serviceId, 'srv-2');
      assert.equal(res[1].bookings, 1);
      assert.equal(res[1].percentage, 33.33);
    });

    test('rejects decimals, non-integers, negative numbers, and numbers over 50 for limit', async () => {
      await assert.rejects(
        async () => getTopServicesData('biz-123', { limit: 5.5 }),
        (err) => err.code === 'INVALID_LIMIT'
      );
      await assert.rejects(
        async () => getTopServicesData('biz-123', { limit: 0 }),
        (err) => err.code === 'INVALID_LIMIT'
      );
      await assert.rejects(
        async () => getTopServicesData('biz-123', { limit: 100 }),
        (err) => err.code === 'INVALID_LIMIT'
      );
      await assert.rejects(
        async () => getTopServicesData('biz-123', { sortBy: 'revenue' }),
        (err) => err.code === 'INVALID_SORT'
      );
    });
  });

  describe('Employee Analytics (getEmployeeAnalyticsData)', () => {
    test('correctly attributes multi-employee service assignments and handles overlapping blocks without double-counting', async () => {
      const mockEmployees = [
        {
          id: 'emp-1',
          name: 'John Barber',
          businessId: 'biz-123',
          schedules: [
            { dayOfWeek: 'monday', startTime: '09:00', endTime: '17:00' }, // 8h = 480m
          ],
        },
        {
          id: 'emp-2',
          name: 'Jane Stylist',
          businessId: 'biz-123',
          schedules: [
            { dayOfWeek: 'monday', startTime: '09:00', endTime: '17:00' }, // 8h = 480m
          ],
        },
      ];

      const mockAllAppointments = [
        {
          id: 'app-1',
          userId: 'emp-1',
          status: 'COMPLETED',
          durationMin: 60,
          services: [
            { userId: 'emp-1', service: { durationMin: 30, cleaningTimeMin: 0 } },
            { userId: 'emp-2', service: { durationMin: 30, cleaningTimeMin: 0 } },
          ],
        },
      ];

      const mockPrisma = {
        user: {
          findMany: async () => mockEmployees,
        },
        blockedTime: {
          findMany: async () => [
            { date: new Date('2025-01-06T00:00:00Z'), start: '12:00', end: '13:00', userId: 'emp-1' },
            { date: new Date('2025-01-06T00:00:00Z'), start: '12:30', end: '13:30', userId: 'emp-1' }, // Overlaps: 12:00-13:30 = 90 mins total
          ],
        },
        appointment: {
          findMany: async () => mockAllAppointments,
        },
        appointmentService: {
          findMany: async () => [{ userId: 'emp-1' }, { userId: 'emp-2' }],
        },
      };

      setPrismaClientForTesting(mockPrisma);

      const res = await getEmployeeAnalyticsData('biz-123', {
        startDate: '2025-01-06',
        endDate: '2025-01-06',
        timezone: 'UTC',
      });

      assert.equal(res.length, 2);

      const emp1 = res.find(e => e.userId === 'emp-1');
      assert.equal(emp1.assignedAppointments, 1);
      assert.equal(emp1.occupiedMinutes, 30); // only emp-1 service duration counted
      // 480 mins - 90 mins merged blocked = 390 mins available
      assert.equal(emp1.availableWorkingMinutes, 390);

      const emp2 = res.find(e => e.userId === 'emp-2');
      assert.equal(emp2.assignedAppointments, 1);
      assert.equal(emp2.occupiedMinutes, 30); // only emp-2 service duration counted
      assert.equal(emp2.availableWorkingMinutes, 480);
    });

    test('attributes unassigned services to appointment-level employee when app.userId is present', async () => {
      const mockEmployees = [
        {
          id: 'emp-app-level',
          name: 'App Level User',
          businessId: 'biz-123',
          schedules: [
            { dayOfWeek: 'monday', startTime: '09:00', endTime: '17:00' },
          ],
        },
      ];

      const mockAllAppointments = [
        {
          id: 'app-unassigned-srv',
          userId: 'emp-app-level',
          status: 'COMPLETED',
          durationMin: 45,
          services: [
            { userId: null, service: { durationMin: 45, cleaningTimeMin: 0 } },
          ],
        },
      ];

      const mockPrisma = {
        user: { findMany: async () => mockEmployees },
        blockedTime: { findMany: async () => [] },
        appointment: { findMany: async () => mockAllAppointments },
        appointmentService: { findMany: async () => [] },
      };

      setPrismaClientForTesting(mockPrisma);

      const res = await getEmployeeAnalyticsData('biz-123', {
        startDate: '2025-01-06',
        endDate: '2025-01-06',
        timezone: 'UTC',
      });

      assert.equal(res[0].occupiedMinutes, 45);
    });

    test('returns occupancyRate null when employee has no schedule or 0 working minutes', async () => {
      const mockEmployees = [
        {
          id: 'emp-no-sched',
          name: 'No Schedule Employee',
          businessId: 'biz-123',
          schedules: [],
        },
      ];

      const mockPrisma = {
        user: { findMany: async () => mockEmployees },
        blockedTime: { findMany: async () => [] },
        appointment: { findMany: async () => [] },
        appointmentService: { findMany: async () => [] },
      };

      setPrismaClientForTesting(mockPrisma);

      const res = await getEmployeeAnalyticsData('biz-123', {
        startDate: '2025-01-01',
        endDate: '2025-01-01',
        timezone: 'UTC',
      });

      assert.equal(res[0].availableWorkingMinutes, 0);
      assert.equal(res[0].occupancyRate, null);
    });

    test('throws UNAUTHORIZED_EMPLOYEE when requesting a userId not belonging to business', async () => {
      const mockPrisma = {
        user: { findMany: async () => [{ id: 'emp-1', businessId: 'biz-123', schedules: [] }] },
      };

      setPrismaClientForTesting(mockPrisma);

      await assert.rejects(
        async () => getEmployeeAnalyticsData('biz-123', { userId: 'emp-OTHER' }),
        (err) => err.code === 'UNAUTHORIZED_EMPLOYEE'
      );
    });
  });

  describe('Client Analytics (getClientsAnalyticsData)', () => {
    test('segments new, returning, retained and inactive clients from valid business appointments', async () => {
      const currentRows = [
        { businessClientId: 'new-client', _count: { _all: 2 }, _min: { date: new Date('2025-01-05T12:00:00Z') }, _max: { date: new Date('2025-01-10T12:00:00Z') } },
        { businessClientId: 'retained-client', _count: { _all: 1 }, _min: { date: new Date('2025-01-10T12:00:00Z') }, _max: { date: new Date('2025-01-10T12:00:00Z') } },
        { businessClientId: 'returning-client', _count: { _all: 1 }, _min: { date: new Date('2025-01-12T12:00:00Z') }, _max: { date: new Date('2025-01-12T12:00:00Z') } },
      ];
      const previousRows = [
        { businessClientId: 'retained-client', _count: { _all: 1 }, _min: { date: new Date('2024-12-10T12:00:00Z') }, _max: { date: new Date('2024-12-10T12:00:00Z') } },
        { businessClientId: 'previous-only', _count: { _all: 2 }, _min: { date: new Date('2024-12-12T12:00:00Z') }, _max: { date: new Date('2024-12-14T12:00:00Z') } },
      ];
      const beforePreviousRows = [
        { businessClientId: 'retained-client', _count: { _all: 1 }, _min: { date: new Date('2024-11-10T12:00:00Z') }, _max: { date: new Date('2024-11-10T12:00:00Z') } },
      ];
      const currentHistory = [
        ...currentRows,
        { businessClientId: 'retained-client', _count: { _all: 4 }, _min: { date: new Date('2024-11-10T12:00:00Z') }, _max: { date: new Date('2025-01-10T12:00:00Z') } },
        { businessClientId: 'returning-client', _count: { _all: 3 }, _min: { date: new Date('2024-10-10T12:00:00Z') }, _max: { date: new Date('2025-01-12T12:00:00Z') } },
        { businessClientId: 'inactive-client', _count: { _all: 8 }, _min: { date: new Date('2024-02-01T12:00:00Z') }, _max: { date: new Date('2024-08-01T12:00:00Z') } },
      ];
      const previousHistory = [
        ...previousRows,
        { businessClientId: 'inactive-client', _count: { _all: 8 }, _min: { date: new Date('2024-02-01T12:00:00Z') }, _max: { date: new Date('2024-08-01T12:00:00Z') } },
      ];
      const mockPrisma = {
        appointment: {
          groupBy: async ({ where }) => {
            if (where.date.gte && where.date.gte.toISOString().startsWith('2025-01-01')) return currentRows;
            if (where.date.gte && where.date.gte.toISOString().startsWith('2024-12')) return previousRows;
            if (where.date.gte) return beforePreviousRows;
            if (where.date.lte.toISOString().startsWith('2025-01')) return currentHistory;
            return previousHistory;
          },
        },
        businessClient: {
          findMany: async ({ where }) => where.id.in.map((id) => ({
            id,
            client: { name: `Name ${id}` },
          })),
        },
      };
      setPrismaClientForTesting(mockPrisma);

      const result = await getClientsAnalyticsData('biz-123', {
        startDate: '2025-01-01',
        endDate: '2025-01-31',
        timezone: 'UTC',
      });

      assert.equal(result.totalUniqueClients.current, 3);
      assert.equal(result.newClients.current, 1);
      assert.equal(result.returningClients.current, 2);
      assert.equal(result.retentionRate.current, 50);
      assert.equal(result.inactiveClients.current, 1);
      assert.equal(result.inactiveThresholdCounts[30], 1);
      assert.equal(result.inactiveThresholdCounts[45], 1);
      assert.equal(result.inactiveThresholdCounts[60], 1);
      assert.equal(result.inactiveClientsList[0].businessClientId, 'inactive-client');
      assert.equal(result.inactiveClientsList[0].totalHistoricalAppointments, 8);
    });

    test('rejects invalid client segments and inactivity thresholds', async () => {
      await assert.rejects(
        () => getClientsAnalyticsData('biz-123', { segment: 'lost' }),
        (error) => error.code === 'INVALID_SEGMENT'
      );
      await assert.rejects(
        () => getClientsAnalyticsData('biz-123', { inactiveDays: 90 }),
        (error) => error.code === 'INVALID_INACTIVE_DAYS'
      );
    });
  });

  describe('Demand Analytics (getDemandAnalyticsData)', () => {
    test('calculates schedule capacity and occupied minutes with overlapping blocks merged', async () => {
      const mockPrisma = {
        business: {
          findFirst: async () => ({
            businessHours: {
              monday: { open: '09:00', close: '11:00', closed: false },
            },
            specialDays: { configured: true },
          }),
        },
        user: {
          findMany: async () => [{
            id: 'employee-1',
            schedules: [{ dayOfWeek: 'monday', startTime: '09:00', endTime: '11:00' }],
          }],
        },
        blockedTime: {
          findMany: async () => [
            { date: new Date('2025-01-06T00:00:00Z'), start: '09:30', end: '10:00', userId: null },
            { date: new Date('2025-01-06T00:00:00Z'), start: '09:45', end: '10:30', userId: 'employee-1' },
          ],
        },
        appointment: {
          findMany: async () => [{
            date: new Date('2025-01-06T09:30:00Z'),
            status: 'COMPLETED',
            startTimeMinutes: 570,
            endTimeMinutes: 630,
            userId: null,
            services: [{
              userId: 'employee-1',
              startTimeMinutes: 570,
              endTimeMinutes: 630,
              service: { durationMin: 60, cleaningTimeMin: 0 },
            }],
          }],
        },
      };
      setPrismaClientForTesting(mockPrisma);

      const result = await getDemandAnalyticsData('biz-123', {
        startDate: '2025-01-06',
        endDate: '2025-01-06',
        timezone: 'UTC',
      });
      const mondayNine = result.slots.find((slot) => slot.dayOfWeek === 'monday' && slot.timeSlot === '09:00');
      const mondayTen = result.slots.find((slot) => slot.dayOfWeek === 'monday' && slot.timeSlot === '10:00');

      assert.equal(mondayNine.appointments, 1);
      assert.equal(mondayNine.completedAppointments, 1);
      assert.equal(mondayNine.availableMinutes, 30);
      assert.equal(mondayNine.occupiedMinutes, 30);
      assert.equal(mondayNine.occupancyRate, 100);
      assert.equal(mondayTen.availableMinutes, 30);
      assert.equal(mondayTen.occupiedMinutes, 30);
      assert.equal(result.occupiedBeyondAvailabilityMinutes, 0);
      assert.deepEqual(result.openHours, [9, 10]);
      assert.match(result.dataCoverage.message, /días especiales configurados/);
    });

    test('rejects invalid dates before reading demand data', async () => {
      await assert.rejects(
        () => getDemandAnalyticsData('biz-123', { timezone: 'Invalid/Zone' }),
        (error) => error.code === 'INVALID_TIMEZONE'
      );
    });
  });

  describe('Controllers Validation & Error Handling', () => {
    test('getOverview returns 400 on INVALID_DATES error', async () => {
      const req = { user: { businessId: 'biz-1' }, query: { startDate: '2025-02-01', endDate: '2025-01-01' } };
      let statusResult = null;
      let jsonResult = null;
      const res = {
        status: (code) => {
          statusResult = code;
          return { json: (data) => { jsonResult = data; } };
        },
      };

      await analyticsController.getOverview(req, res);
      assert.equal(statusResult, 400);
      assert.ok(jsonResult.error);
    });

    test('getAppointmentsOverTime returns 400 on INVALID_INTERVAL error', async () => {
      const req = { user: { businessId: 'biz-1' }, query: { interval: 'invalid' } };
      let statusResult = null;
      let jsonResult = null;
      const res = {
        status: (code) => {
          statusResult = code;
          return { json: (data) => { jsonResult = data; } };
        },
      };

      await analyticsController.getAppointmentsOverTime(req, res);
      assert.equal(statusResult, 400);
      assert.ok(jsonResult.error);
    });

    test('getTopServices returns 400 on INVALID_LIMIT error', async () => {
      const req = { user: { businessId: 'biz-1' }, query: { limit: '5.5' } };
      let statusResult = null;
      let jsonResult = null;
      const res = {
        status: (code) => {
          statusResult = code;
          return { json: (data) => { jsonResult = data; } };
        },
      };

      await analyticsController.getTopServices(req, res);
      assert.equal(statusResult, 400);
      assert.equal(jsonResult.error, 'Limit must be an integer between 1 and 50');
    });

    test('getEmployeeAnalytics returns 400 on UNAUTHORIZED_EMPLOYEE error', async () => {
      const mockPrisma = {
        user: { findMany: async () => [] },
      };
      setPrismaClientForTesting(mockPrisma);

      const req = { user: { businessId: 'biz-1' }, query: { userId: 'unauthorized-user' } };
      let statusResult = null;
      let jsonResult = null;
      const res = {
        status: (code) => {
          statusResult = code;
          return { json: (data) => { jsonResult = data; } };
        },
      };

      await analyticsController.getEmployeeAnalytics(req, res);
      assert.equal(statusResult, 400);
      assert.equal(jsonResult.error, 'Employee not found or unauthorized');
    });

    test('getClientAnalytics rejects an unsupported segment', async () => {
      const req = { user: { businessId: 'biz-1' }, query: { segment: 'lost' } };
      let statusResult = null;
      let jsonResult = null;
      const res = {
        status: (code) => {
          statusResult = code;
          return { json: (data) => { jsonResult = data; } };
        },
      };

      await analyticsController.getClientAnalytics(req, res);
      assert.equal(statusResult, 400);
      assert.equal(jsonResult.error, 'Segment must be all, new, returning, or inactive');
    });

    test('getDemandAnalytics rejects an invalid timezone', async () => {
      const req = { user: { businessId: 'biz-1' }, query: { timezone: 'Invalid/Zone' } };
      let statusResult = null;
      let jsonResult = null;
      const res = {
        status: (code) => {
          statusResult = code;
          return { json: (data) => { jsonResult = data; } };
        },
      };

      await analyticsController.getDemandAnalytics(req, res);
      assert.equal(statusResult, 400);
      assert.equal(jsonResult.error, 'Invalid timezone parameter');
    });
  });

});
