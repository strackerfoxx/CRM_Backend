import defaultPrisma from '../helpers/prisma.js';
import { parseHourToMinutes, orderedDays } from '../helpers/availability.js';
import { DateTime } from 'luxon';

let prisma = defaultPrisma;

export function setPrismaClientForTesting(mockPrisma) {
  prisma = mockPrisma;
}

/**
 * Validates and parses start and end dates with timezone validation and max range checks.
 * Defaults to the last 30 days if omitted.
 */
export function parseDateRange(startDateStr, endDateStr, timezone = 'UTC', maxDays = 366) {
  if (!timezone || typeof timezone !== 'string' || !DateTime.now().setZone(timezone).isValid) {
    const err = new Error('Invalid timezone parameter');
    err.code = 'INVALID_TIMEZONE';
    throw err;
  }

  let endDate;
  if (endDateStr) {
    const parsedEnd = DateTime.fromISO(endDateStr, { zone: timezone });
    if (!parsedEnd.isValid) {
      const err = new Error('Invalid endDate format');
      err.code = 'INVALID_DATES';
      throw err;
    }
    endDate = parsedEnd.endOf('day').toJSDate();
  } else {
    endDate = DateTime.now().setZone(timezone).endOf('day').toJSDate();
  }

  let startDate;
  if (startDateStr) {
    const parsedStart = DateTime.fromISO(startDateStr, { zone: timezone });
    if (!parsedStart.isValid) {
      const err = new Error('Invalid startDate format');
      err.code = 'INVALID_DATES';
      throw err;
    }
    startDate = parsedStart.startOf('day').toJSDate();
  } else {
    startDate = DateTime.fromJSDate(endDate).setZone(timezone).minus({ days: 30 }).startOf('day').toJSDate();
  }

  if (startDate > endDate) {
    const err = new Error('startDate cannot be after endDate');
    err.code = 'INVALID_DATES';
    throw err;
  }

  const diffDays = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays > maxDays) {
    const err = new Error(`Date range exceeds maximum allowed limit of ${maxDays} days`);
    err.code = 'DATE_RANGE_EXCEEDED';
    throw err;
  }

  return { startDate, endDate };
}

/**
 * Calculates previous period date boundaries matching the exact duration of current period.
 */
export function calculatePreviousPeriod(startDate, endDate) {
  const durationMs = endDate.getTime() - startDate.getTime();
  const prevEndDate = new Date(startDate.getTime() - 1);
  const prevStartDate = new Date(prevEndDate.getTime() - durationMs);
  return { prevStartDate, prevEndDate };
}

/**
 * Helper to compute comparison stats (current, previous, change, percentageChange).
 */
export function calculateMetricComparison(current, previous) {
  const change = Number((current - previous).toFixed(2));
  let percentageChange = null;
  if (previous > 0) {
    percentageChange = Number((((current - previous) / previous) * 100).toFixed(2));
  }
  return {
    current: Number(current.toFixed(2)),
    previous: Number(previous.toFixed(2)),
    change,
    percentageChange,
  };
}

function getStatusCounts(groups) {
  const counts = { SCHEDULED: 0, CONFIRMED: 0, COMPLETED: 0, CANCELED: 0 };
  for (const group of groups) {
    if (Object.prototype.hasOwnProperty.call(counts, group.status)) {
      counts[group.status] = group._count._all;
    }
  }
  return counts;
}

function sumAppointmentStatuses(counts) {
  return counts.SCHEDULED + counts.CONFIRMED + counts.COMPLETED + counts.CANCELED;
}

function calculateRate(numerator, denominator) {
  return denominator > 0 ? Number(((numerator / denominator) * 100).toFixed(2)) : 0;
}

function mergeMinuteIntervals(intervals) {
  const sorted = intervals
    .filter((interval) => Number.isFinite(interval.start) && Number.isFinite(interval.end) && interval.end > interval.start)
    .sort((a, b) => a.start - b.start);
  const merged = [];

  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) {
      last.end = Math.max(last.end, interval.end);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

function sumIntervalMinutes(intervals) {
  return intervals.reduce((total, interval) => total + interval.end - interval.start, 0);
}

function getIntersectionMinutes(leftIntervals, rightIntervals) {
  let total = 0;
  for (const left of leftIntervals) {
    for (const right of rightIntervals) {
      total += Math.max(0, Math.min(left.end, right.end) - Math.max(left.start, right.start));
    }
  }
  return total;
}

/**
 * Merges overlapping/adjacent blocked time intervals and clips them to working schedule.
 */
export function mergeAndClipBlockedIntervals(dayBlocks, schedStart, schedEnd) {
  const intervals = [];

  for (const b of dayBlocks) {
    const bStart = parseHourToMinutes(b.start);
    const bEnd = parseHourToMinutes(b.end);

    if (isNaN(bStart) || isNaN(bEnd) || bEnd <= bStart) continue;

    const start = Math.max(schedStart, bStart);
    const end = Math.min(schedEnd, bEnd);

    if (end > start) {
      intervals.push({ start, end });
    }
  }

  if (intervals.length === 0) return 0;

  intervals.sort((a, b) => a.start - b.start);

  const merged = [];
  for (const interval of intervals) {
    if (merged.length === 0) {
      merged.push({ ...interval });
    } else {
      const last = merged[merged.length - 1];
      if (interval.start <= last.end) {
        last.end = Math.max(last.end, interval.end);
      } else {
        merged.push({ ...interval });
      }
    }
  }

  let totalBlockedMins = 0;
  for (const item of merged) {
    totalBlockedMins += (item.end - item.start);
  }

  return totalBlockedMins;
}

/**
 * 1. Business Overview Analytics
 */
export async function getOverviewData(businessId, { startDate: sStr, endDate: eStr, timezone = 'UTC' }) {
  const { startDate, endDate } = parseDateRange(sStr, eStr, timezone, 366);
  const { prevStartDate, prevEndDate } = calculatePreviousPeriod(startDate, endDate);

  const nowLuxon = DateTime.now().setZone(timezone);
  const todayStart = nowLuxon.startOf('day').toJSDate();
  const todayEnd = nowLuxon.endOf('day').toJSDate();

  // A. Today's appointments (independent of historical period filter)
  const todaysAppointments = await prisma.appointment.count({
    where: {
      businessId,
      deletedAt: null,
      businessClient: { is: { businessId, deletedAt: null } },
      date: { gte: todayStart, lte: todayEnd },
      status: { in: ['SCHEDULED', 'CONFIRMED', 'COMPLETED'] },
    },
  });

  const appointmentWhere = (periodStart, periodEnd) => ({
    businessId,
    deletedAt: null,
    date: { gte: periodStart, lte: periodEnd },
    businessClient: { is: { businessId, deletedAt: null } },
  });
  const [currStatusGroups, prevStatusGroups, currValue, prevValue] = await Promise.all([
    prisma.appointment.groupBy({
      by: ['status'],
      where: appointmentWhere(startDate, endDate),
      _count: { _all: true },
    }),
    prisma.appointment.groupBy({
      by: ['status'],
      where: appointmentWhere(prevStartDate, prevEndDate),
      _count: { _all: true },
    }),
    prisma.appointment.aggregate({
      where: { ...appointmentWhere(startDate, endDate), status: 'COMPLETED' },
      _sum: { amount: true },
    }),
    prisma.appointment.aggregate({
      where: { ...appointmentWhere(prevStartDate, prevEndDate), status: 'COMPLETED' },
      _sum: { amount: true },
    }),
  ]);
  const currStatuses = getStatusCounts(currStatusGroups);
  const prevStatuses = getStatusCounts(prevStatusGroups);
  const currCompleted = currStatuses.COMPLETED;
  const prevCompleted = prevStatuses.COMPLETED;
  const currTotalAppointments = sumAppointmentStatuses(currStatuses);
  const prevTotalAppointments = sumAppointmentStatuses(prevStatuses);

  // C. New clients: clients whose FIRST non-canceled appointment date falls within the period
  // Optimized 2-step candidate queries to avoid full table scan across all history
  const [currCandidates, prevCandidates] = await Promise.all([
    prisma.appointment.groupBy({
      by: ['businessClientId'],
      where: {
        businessId,
        deletedAt: null,
        businessClient: { is: { businessId, deletedAt: null } },
        status: { not: 'CANCELED' },
        date: { gte: startDate, lte: endDate },
      },
    }),
    prisma.appointment.groupBy({
      by: ['businessClientId'],
      where: {
        businessId,
        deletedAt: null,
        businessClient: { is: { businessId, deletedAt: null } },
        status: { not: 'CANCELED' },
        date: { gte: prevStartDate, lte: prevEndDate },
      },
    }),
  ]);

  let currNewClients = 0;
  if (currCandidates.length > 0) {
    const currCandidateIds = currCandidates.map((c) => c.businessClientId);
    const currPriors = await prisma.appointment.groupBy({
      by: ['businessClientId'],
      where: {
        businessId,
        deletedAt: null,
        businessClient: { is: { businessId, deletedAt: null } },
        status: { not: 'CANCELED' },
        date: { lt: startDate },
        businessClientId: { in: currCandidateIds },
      },
    });
    const currPriorSet = new Set(currPriors.map((c) => c.businessClientId));
    currNewClients = currCandidateIds.filter((id) => !currPriorSet.has(id)).length;
  }

  let prevNewClients = 0;
  if (prevCandidates.length > 0) {
    const prevCandidateIds = prevCandidates.map((c) => c.businessClientId);
    const prevPriors = await prisma.appointment.groupBy({
      by: ['businessClientId'],
      where: {
        businessId,
        deletedAt: null,
        businessClient: { is: { businessId, deletedAt: null } },
        status: { not: 'CANCELED' },
        date: { lt: prevStartDate },
        businessClientId: { in: prevCandidateIds },
      },
    });
    const prevPriorSet = new Set(prevPriors.map((c) => c.businessClientId));
    prevNewClients = prevCandidateIds.filter((id) => !prevPriorSet.has(id)).length;
  }

  const currCancellationRate = calculateRate(currStatuses.CANCELED, currTotalAppointments);
  const prevCancellationRate = calculateRate(prevStatuses.CANCELED, prevTotalAppointments);
  const currReturningClients = currCandidates.length - currNewClients;
  const prevReturningClients = prevCandidates.length - prevNewClients;
  const currNewClientRate = calculateRate(currNewClients, currCandidates.length);
  const prevNewClientRate = calculateRate(prevNewClients, prevCandidates.length);
  const currReturningClientRate = calculateRate(currReturningClients, currCandidates.length);
  const prevReturningClientRate = calculateRate(prevReturningClients, prevCandidates.length);
  const currCompletionRate = calculateRate(currStatuses.COMPLETED, currTotalAppointments);
  const prevCompletionRate = calculateRate(prevStatuses.COMPLETED, prevTotalAppointments);
  const currCompletedValue = currValue._sum.amount || 0;
  const prevCompletedValue = prevValue._sum.amount || 0;
  const currAverageCompletedValue = currCompleted > 0 ? currCompletedValue / currCompleted : 0;
  const prevAverageCompletedValue = prevCompleted > 0 ? prevCompletedValue / prevCompleted : 0;

  return {
    todaysAppointments,
    completedAppointments: calculateMetricComparison(currCompleted, prevCompleted),
    newClients: calculateMetricComparison(currNewClients, prevNewClients),
    totalUniqueClients: calculateMetricComparison(currCandidates.length, prevCandidates.length),
    returningClients: calculateMetricComparison(currReturningClients, prevReturningClients),
    newClientRate: calculateMetricComparison(currNewClientRate, prevNewClientRate),
    returningClientRate: calculateMetricComparison(currReturningClientRate, prevReturningClientRate),
    totalAppointments: calculateMetricComparison(currTotalAppointments, prevTotalAppointments),
    scheduledAppointments: calculateMetricComparison(currStatuses.SCHEDULED, prevStatuses.SCHEDULED),
    confirmedAppointments: calculateMetricComparison(currStatuses.CONFIRMED, prevStatuses.CONFIRMED),
    completedAppointmentsCount: calculateMetricComparison(currStatuses.COMPLETED, prevStatuses.COMPLETED),
    canceledAppointments: calculateMetricComparison(currStatuses.CANCELED, prevStatuses.CANCELED),
    completionRate: calculateMetricComparison(currCompletionRate, prevCompletionRate),
    cancellationRate: calculateMetricComparison(currCancellationRate, prevCancellationRate),
    completedAppointmentValue: calculateMetricComparison(currCompletedValue, prevCompletedValue),
    averageCompletedAppointmentValue: calculateMetricComparison(currAverageCompletedValue, prevAverageCompletedValue),
    totalRevenue: calculateMetricComparison(currCompletedValue, prevCompletedValue),
    previousRevenue: prevCompletedValue,
    revenueComparison: calculateMetricComparison(currCompletedValue, prevCompletedValue),
    averageTicket: calculateMetricComparison(currAverageCompletedValue, prevAverageCompletedValue),
    revenuePerAppointment: calculateMetricComparison(currAverageCompletedValue, prevAverageCompletedValue),
    totalPayments: 0,
    revenueAvailable: true,
    revenueSource: 'completed_appointments',
    revenueUnavailableReason: null,
    revenueDisclaimer: 'Estimación temporal basada en el importe registrado de citas completadas. No representa ingresos cobrados ni pagos confirmados en Aera.',
    noShowAvailable: false,
    period: {
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
    },
  };
}

/**
 * 2. Appointment Trends over time
 */
export async function getAppointmentsOverTimeData(businessId, { startDate: sStr, endDate: eStr, interval = 'day', timezone = 'UTC' }) {
  const allowedIntervals = ['day', 'week', 'month'];
  if (!allowedIntervals.includes(interval)) {
    const err = new Error('Invalid interval. Supported values: day, week, month');
    err.code = 'INVALID_INTERVAL';
    throw err;
  }

  const { startDate, endDate } = parseDateRange(sStr, eStr, timezone, 366);

  const [appointments, firstValidAppointments] = await Promise.all([
    prisma.appointment.findMany({
      where: {
        businessId,
        deletedAt: null,
        businessClient: { is: { businessId, deletedAt: null } },
        date: { gte: startDate, lte: endDate },
      },
      select: {
        date: true,
        status: true,
        businessClientId: true,
        amount: true,
      },
    }),
    prisma.appointment.groupBy({
      by: ['businessClientId'],
      where: {
        businessId,
        deletedAt: null,
        businessClient: { is: { businessId, deletedAt: null } },
        status: { not: 'CANCELED' },
        date: { lte: endDate },
      },
      _min: { date: true },
    }),
  ]);
  const firstValidDateByClient = new Map(
    firstValidAppointments.map((item) => [item.businessClientId, item._min.date])
  );
  const getBucketKey = (date, bucketInterval) => {
    const dateTime = DateTime.fromJSDate(date).setZone(timezone);
    if (bucketInterval === 'day') return dateTime.toISODate();
    if (bucketInterval === 'week') return dateTime.startOf('week').toISODate();
    return dateTime.toFormat('yyyy-MM');
  };

  // Generate continuous buckets
  const buckets = [];
  let currentLuxon = DateTime.fromJSDate(startDate).setZone(timezone);
  const endLuxon = DateTime.fromJSDate(endDate).setZone(timezone);

  const bucketMap = new Map();

  while (currentLuxon <= endLuxon) {
    let key;
    if (interval === 'day') {
      key = currentLuxon.toISODate();
      currentLuxon = currentLuxon.plus({ days: 1 });
    } else if (interval === 'week') {
      key = currentLuxon.startOf('week').toISODate();
      currentLuxon = currentLuxon.plus({ weeks: 1 });
    } else if (interval === 'month') {
      key = currentLuxon.toFormat('yyyy-MM');
      currentLuxon = currentLuxon.plus({ months: 1 });
    }

    if (!bucketMap.has(key)) {
      const bucketObj = {
        date: key,
        completed: 0,
        pending: 0,
        canceled: 0,
        total: 0,
        completedAppointments: 0,
        canceledAppointments: 0,
        pendingAppointments: 0,
        completedAppointmentValue: 0,
        newClientIds: new Set(),
        returningClientIds: new Set(),
        revenue: null,
        revenueAvailable: false,
      };
      bucketMap.set(key, bucketObj);
      buckets.push(bucketObj);
    }
  }

  // Aggregate appointments into buckets
  for (const app of appointments) {
    const key = getBucketKey(app.date, interval);

    let bucket = bucketMap.get(key);
    if (!bucket) {
      bucket = {
        date: key,
        completed: 0,
        pending: 0,
        canceled: 0,
        total: 0,
        completedAppointments: 0,
        canceledAppointments: 0,
        pendingAppointments: 0,
        completedAppointmentValue: 0,
        newClientIds: new Set(),
        returningClientIds: new Set(),
        revenue: null,
        revenueAvailable: false,
      };
      bucketMap.set(key, bucket);
      buckets.push(bucket);
    }

    if (app.status === 'COMPLETED') {
      bucket.completed++;
      bucket.completedAppointments++;
      bucket.completedAppointmentValue += app.amount || 0;
    } else if (app.status === 'SCHEDULED' || app.status === 'CONFIRMED') {
      bucket.pending++;
      bucket.pendingAppointments++;
    } else if (app.status === 'CANCELED') {
      bucket.canceled++;
      bucket.canceledAppointments++;
    }
    bucket.total++;

    if (app.status !== 'CANCELED' && app.businessClientId) {
      const firstValidDate = firstValidDateByClient.get(app.businessClientId);
      if (
        firstValidDate
        && firstValidDate >= startDate
        && firstValidDate <= endDate
        && getBucketKey(firstValidDate, interval) === key
      ) {
        bucket.newClientIds.add(app.businessClientId);
      } else {
        bucket.returningClientIds.add(app.businessClientId);
      }
    }
  }

  buckets.sort((a, b) => a.date.localeCompare(b.date));

  return buckets.map(({
    newClientIds,
    returningClientIds,
    ...bucket
  }) => ({
    ...bucket,
    newClients: newClientIds.size,
    returningClients: returningClientIds.size,
  }));
}

/**
 * 3. Top Services
 */
export async function getTopServicesData(businessId, {
  startDate: sStr,
  endDate: eStr,
  limit: limitRaw = 5,
  sortBy = 'popularity',
  timezone = 'UTC',
}) {
  const limitNum = Number(limitRaw);
  if (isNaN(limitNum) || !Number.isInteger(limitNum) || limitNum < 1 || limitNum > 50) {
    const err = new Error('Limit must be an integer between 1 and 50');
    err.code = 'INVALID_LIMIT';
    throw err;
  }
  if (!['popularity', 'completedBookings'].includes(sortBy)) {
    const err = new Error('Supported sort values are popularity and completedBookings; revenue is unavailable without payment records');
    err.code = 'INVALID_SORT';
    throw err;
  }

  const { startDate, endDate } = parseDateRange(sStr, eStr, timezone, 366);
  const { prevStartDate, prevEndDate } = calculatePreviousPeriod(startDate, endDate);
  const findServicesForPeriod = (periodStart, periodEnd) => prisma.appointmentService.findMany({
    where: {
      appointment: {
        businessId,
        deletedAt: null,
        businessClient: { is: { businessId, deletedAt: null } },
        date: { gte: periodStart, lte: periodEnd },
        status: { in: ['SCHEDULED', 'CONFIRMED', 'COMPLETED', 'CANCELED'] },
      },
      service: { businessId },
    },
    include: {
      appointment: { select: { status: true } },
      service: {
        select: {
          id: true,
          name: true,
          businessId: true,
        },
      },
    },
  });

  const [appointmentServices, previousAppointmentServices] = await Promise.all([
    findServicesForPeriod(startDate, endDate),
    findServicesForPeriod(prevStartDate, prevEndDate),
  ]);
  const serviceCounts = new Map();
  const previousCounts = new Map();
  let totalServiceBookings = 0;

  for (const item of appointmentServices) {
    if (!item.service || item.service.businessId !== businessId) continue;

    const sId = item.service.id;
    if (!serviceCounts.has(sId)) {
      serviceCounts.set(sId, {
        serviceId: sId,
        serviceName: item.service.name,
        bookings: 0,
        completedBookings: 0,
        canceledBookings: 0,
      });
    }
    const service = serviceCounts.get(sId);
    if (item.appointment.status === 'CANCELED') {
      service.canceledBookings++;
    } else {
      service.bookings++;
      totalServiceBookings++;
      if (item.appointment.status === 'COMPLETED') service.completedBookings++;
    }
  }

  for (const item of previousAppointmentServices) {
    if (!item.service || item.service.businessId !== businessId || item.appointment.status === 'CANCELED') continue;
    previousCounts.set(item.service.id, (previousCounts.get(item.service.id) || 0) + 1);
  }

  const sortedServices = Array.from(serviceCounts.values())
    .sort((a, b) => {
      const currentValue = sortBy === 'completedBookings' ? a.completedBookings : a.bookings;
      const previousValue = sortBy === 'completedBookings' ? b.completedBookings : b.bookings;
      return previousValue - currentValue || b.bookings - a.bookings || a.serviceName.localeCompare(b.serviceName);
    })
    .slice(0, limitNum);

  return sortedServices.map((s) => ({
    serviceId: s.serviceId,
    serviceName: s.serviceName,
    bookings: s.bookings,
    completedBookings: s.completedBookings,
    canceledBookings: s.canceledBookings,
    percentage: totalServiceBookings > 0 ? Number(((s.bookings / totalServiceBookings) * 100).toFixed(2)) : 0,
    previousBookings: previousCounts.get(s.serviceId) || 0,
    bookingComparison: calculateMetricComparison(s.bookings, previousCounts.get(s.serviceId) || 0),
  }));
}

/**
 * 4. Employee Analytics
 */
export async function getEmployeeAnalyticsData(businessId, { startDate: sStr, endDate: eStr, userId, timezone = 'UTC' }) {
  const { startDate, endDate } = parseDateRange(sStr, eStr, timezone, 366);
  const { prevStartDate, prevEndDate } = calculatePreviousPeriod(startDate, endDate);

  // Fetch active employees of the business
  const employees = await prisma.user.findMany({
    where: {
      businessId,
      deletedAt: null,
    },
    include: {
      schedules: {
        where: { deletedAt: null },
      },
    },
  });

  let targetEmployees = employees;
  if (userId) {
    targetEmployees = employees.filter((e) => e.id === userId);
    if (targetEmployees.length === 0) {
      const err = new Error('Employee not found or unauthorized');
      err.code = 'UNAUTHORIZED_EMPLOYEE';
      throw err;
    }
  }

  const targetUserIds = targetEmployees.map((e) => e.id);

  // Batch query blocked times and appointments in range for all target employees
  const [blockedTimes, allAppointments, previousAppointments, allCompletedServices] = await Promise.all([
    prisma.blockedTime.findMany({
      where: {
        businessId,
        date: { gte: startDate, lte: endDate },
      },
    }),
    prisma.appointment.findMany({
      where: {
        businessId,
        deletedAt: null,
        businessClient: { is: { businessId, deletedAt: null } },
        date: { gte: startDate, lte: endDate },
        OR: [
          { userId: { in: targetUserIds } },
          { services: { some: { userId: { in: targetUserIds } } } },
        ],
      },
      include: {
        services: {
          include: {
            service: { select: { durationMin: true, cleaningTimeMin: true } },
          },
        },
      },
    }),
    prisma.appointment.findMany({
      where: {
        businessId,
        deletedAt: null,
        businessClient: { is: { businessId, deletedAt: null } },
        date: { gte: prevStartDate, lte: prevEndDate },
        OR: [
          { userId: { in: targetUserIds } },
          { services: { some: { userId: { in: targetUserIds } } } },
        ],
      },
      include: {
        services: {
          include: {
            service: { select: { durationMin: true, cleaningTimeMin: true } },
          },
        },
      },
    }),
    prisma.appointmentService.findMany({
      where: {
        userId: { in: targetUserIds },
        appointment: {
          businessId,
          deletedAt: null,
          businessClient: { is: { businessId, deletedAt: null } },
          date: { gte: startDate, lte: endDate },
          status: 'COMPLETED',
        },
      },
      select: {
        userId: true,
      },
    }),
  ]);

  const results = [];

  for (const emp of targetEmployees) {
    // Filter assigned appointments for this specific employee
    const assignedAppointments = allAppointments.filter(
      (a) => a.userId === emp.id || a.services.some((s) => s.userId === emp.id)
    );
    const previousAssignedAppointments = previousAppointments.filter(
      (a) => a.userId === emp.id || a.services.some((s) => s.userId === emp.id)
    );

    const assignedCount = assignedAppointments.length;
    const completedCount = assignedAppointments.filter((a) => a.status === 'COMPLETED').length;
    const canceledCount = assignedAppointments.filter((a) => a.status === 'CANCELED').length;
    const cancellationRate = assignedCount > 0 ? Number(((canceledCount / assignedCount) * 100).toFixed(2)) : 0;
    const completionRate = calculateRate(completedCount, assignedCount);
    const previousCompletedCount = previousAssignedAppointments.filter((a) => a.status === 'COMPLETED').length;
    const previousCanceledCount = previousAssignedAppointments.filter((a) => a.status === 'CANCELED').length;
    const previousCancellationRate = calculateRate(previousCanceledCount, previousAssignedAppointments.length);
    const previousCompletionRate = calculateRate(previousCompletedCount, previousAssignedAppointments.length);

    // Services performed (completed appointmentServices assigned to employee)
    const servicesPerformed = allCompletedServices.filter((s) => s.userId === emp.id).length;

    // Occupied minutes (non-canceled assigned appointments)
    let occupiedMinutes = 0;
    for (const app of assignedAppointments) {
      if (app.status === 'CANCELED') continue;

      const userServices = app.services.filter((s) => s.userId === emp.id);
      if (userServices.length > 0) {
        for (const s of userServices) {
          occupiedMinutes += (s.service?.durationMin || 0) + (s.service?.cleaningTimeMin || 0);
        }
      } else if (app.userId === emp.id) {
        if (app.services.length === 0) {
          occupiedMinutes += app.durationMin || (app.endTimeMinutes - app.startTimeMinutes) || 0;
        } else {
          // If app has services, sum duration for services unassigned to any specific user
          const unassignedServices = app.services.filter((s) => !s.userId);
          for (const s of unassignedServices) {
            occupiedMinutes += (s.service?.durationMin || 0) + (s.service?.cleaningTimeMin || 0);
          }
        }
      }
    }

    // Available working minutes & Occupancy rate
    let availableWorkingMinutes = 0;
    let currDay = DateTime.fromJSDate(startDate).setZone(timezone);
    const endLuxon = DateTime.fromJSDate(endDate).setZone(timezone);

    while (currDay <= endLuxon) {
      const weekdayStr = orderedDays[currDay.weekday % 7]; // 0=Sunday in orderedDays
      const scheduleIntervals = mergeMinuteIntervals(
        emp.schedules
          .filter((schedule) => schedule.dayOfWeek === weekdayStr && !schedule.deletedAt)
          .map((schedule) => ({
            start: parseHourToMinutes(schedule.startTime),
            end: parseHourToMinutes(schedule.endTime),
          }))
      );

      if (scheduleIntervals.length > 0) {
        const dayBlocks = blockedTimes.filter((block) => {
          const blockDate = DateTime.fromJSDate(block.date).setZone(timezone);
          return blockDate.toISODate() === currDay.toISODate() && (!block.userId || block.userId === emp.id);
        });
        const blockedIntervals = mergeMinuteIntervals(
          dayBlocks.map((block) => ({
            start: parseHourToMinutes(block.start),
            end: parseHourToMinutes(block.end),
          }))
        );
        const totalScheduleMinutes = sumIntervalMinutes(scheduleIntervals);
        const blockedMinutes = getIntersectionMinutes(scheduleIntervals, blockedIntervals);
        availableWorkingMinutes += Math.max(0, totalScheduleMinutes - blockedMinutes);
      }

      currDay = currDay.plus({ days: 1 });
    }

    const occupancyRate = availableWorkingMinutes > 0
      ? Number(((occupiedMinutes / availableWorkingMinutes) * 100).toFixed(2))
      : null;

    results.push({
      userId: emp.id,
      userName: emp.name,
      assignedAppointments: assignedCount,
      completedAppointments: completedCount,
      canceledAppointments: canceledCount,
      cancellationRate,
      completionRate,
      previousPeriodComparison: {
        assignedAppointments: calculateMetricComparison(assignedCount, previousAssignedAppointments.length),
        completedAppointments: calculateMetricComparison(completedCount, previousCompletedCount),
        cancellationRate: calculateMetricComparison(cancellationRate, previousCancellationRate),
        completionRate: calculateMetricComparison(completionRate, previousCompletionRate),
      },
      revenueAvailable: false,
      servicesPerformed,
      occupiedMinutes,
      availableWorkingMinutes,
      occupancyRate,
    });
  }

  return results;
}

export async function getClientsAnalyticsData(businessId, {
  startDate: sStr,
  endDate: eStr,
  timezone = 'UTC',
  limit: limitRaw = 10,
  segment = 'all',
  inactiveDays: inactiveDaysRaw = 45,
}) {
  const limit = Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    const err = new Error('Limit must be an integer between 1 and 50');
    err.code = 'INVALID_LIMIT';
    throw err;
  }
  if (!['all', 'new', 'returning', 'inactive'].includes(segment)) {
    const err = new Error('Segment must be all, new, returning, or inactive');
    err.code = 'INVALID_SEGMENT';
    throw err;
  }
  const inactiveDays = Number(inactiveDaysRaw);
  if (![30, 45, 60].includes(inactiveDays)) {
    const err = new Error('inactiveDays must be 30, 45, or 60');
    err.code = 'INVALID_INACTIVE_DAYS';
    throw err;
  }

  const { startDate, endDate } = parseDateRange(sStr, eStr, timezone, 366);
  const { prevStartDate, prevEndDate } = calculatePreviousPeriod(startDate, endDate);
  const { prevStartDate: beforePrevStartDate, prevEndDate: beforePrevEndDate } = calculatePreviousPeriod(prevStartDate, prevEndDate);
  const activeAppointmentsWhere = (dateRange) => ({
    businessId,
    deletedAt: null,
    businessClient: { is: { businessId, deletedAt: null } },
    status: { not: 'CANCELED' },
    ...(dateRange ? { date: dateRange } : {}),
  });
  const groupClients = (where) => prisma.appointment.groupBy({
    by: ['businessClientId'],
    where,
    _count: { _all: true },
    _min: { date: true },
    _max: { date: true },
  });

  const [currentClients, previousClients, beforePreviousClients, currentHistory, previousHistory] = await Promise.all([
    groupClients(activeAppointmentsWhere({ gte: startDate, lte: endDate })),
    groupClients(activeAppointmentsWhere({ gte: prevStartDate, lte: prevEndDate })),
    groupClients(activeAppointmentsWhere({ gte: beforePrevStartDate, lte: beforePrevEndDate })),
    groupClients(activeAppointmentsWhere({ lte: endDate })),
    groupClients(activeAppointmentsWhere({ lte: prevEndDate })),
  ]);
  const firstVisitByClient = new Map(currentHistory.map((row) => [row.businessClientId, row._min.date]));
  const currentByClient = new Map(currentClients.map((row) => [row.businessClientId, row]));
  const previousClientIds = new Set(previousClients.map((row) => row.businessClientId));
  const beforePreviousClientIds = new Set(beforePreviousClients.map((row) => row.businessClientId));
  const currentClientIds = new Set(currentClients.map((row) => row.businessClientId));
  const newClientIds = new Set(
    currentClients
      .filter((row) => {
        const firstVisit = firstVisitByClient.get(row.businessClientId);
        return firstVisit >= startDate && firstVisit <= endDate;
      })
      .map((row) => row.businessClientId)
  );
  const previousNewClientIds = new Set(
    previousClients
      .filter((row) => {
        const firstVisit = firstVisitByClient.get(row.businessClientId);
        return firstVisit >= prevStartDate && firstVisit <= prevEndDate;
      })
      .map((row) => row.businessClientId)
  );
  const returningClientIds = new Set([...currentClientIds].filter((id) => !newClientIds.has(id)));
  const previousReturningClientIds = new Set([...previousClientIds].filter((id) => !previousNewClientIds.has(id)));
  const retainedCurrentCount = [...currentClientIds].filter((id) => previousClientIds.has(id)).length;
  const retainedPreviousCount = [...previousClientIds].filter((id) => beforePreviousClientIds.has(id)).length;
  const totalCurrentVisits = currentClients.reduce((sum, row) => sum + row._count._all, 0);
  const totalPreviousVisits = previousClients.reduce((sum, row) => sum + row._count._all, 0);
  const currentHistoryByClient = new Map(currentHistory.map((row) => [row.businessClientId, row]));
  const previousHistoryByClient = new Map(previousHistory.map((row) => [row.businessClientId, row]));
  const currentEndDay = DateTime.fromJSDate(endDate).setZone(timezone).startOf('day');
  const previousEndDay = DateTime.fromJSDate(prevEndDate).setZone(timezone).startOf('day');
  const daysSinceVisit = (lastVisit, boundary) => Math.max(
    0,
    Math.floor(boundary.diff(DateTime.fromJSDate(lastVisit).setZone(timezone).startOf('day'), 'days').days)
  );
  const countInactive = (history, boundary, threshold) => history.filter((row) => (
    row._max.date && daysSinceVisit(row._max.date, boundary) >= threshold
  )).length;
  const inactiveThresholdCounts = Object.fromEntries(
    [30, 45, 60].map((threshold) => [threshold, countInactive(currentHistory, currentEndDay, threshold)])
  );
  const previousInactiveCount = countInactive(previousHistory, previousEndDay, inactiveDays);
  const inactiveRows = currentHistory
    .filter((row) => row._max.date && daysSinceVisit(row._max.date, currentEndDay) >= inactiveDays)
    .sort((a, b) => a._max.date - b._max.date)
    .slice(0, limit);
  const segmentIds = segment === 'new'
    ? [...newClientIds]
    : segment === 'returning'
      ? [...returningClientIds]
      : [];
  const idsForList = segment === 'new' || segment === 'returning'
    ? segmentIds
      .sort((a, b) => (currentByClient.get(b)?._count._all || 0) - (currentByClient.get(a)?._count._all || 0))
      .slice(0, limit)
    : inactiveRows.map((row) => row.businessClientId);
  const businessClients = idsForList.length
    ? await prisma.businessClient.findMany({
      where: { id: { in: idsForList }, businessId, deletedAt: null },
      select: { id: true, client: { select: { name: true } } },
    })
    : [];
  const businessClientById = new Map(businessClients.map((client) => [client.id, client]));
  const clients = idsForList.map((id) => {
    const history = currentHistoryByClient.get(id);
    const active = currentByClient.get(id);
    const lastVisit = history?._max.date || null;
    return {
      businessClientId: id,
      name: businessClientById.get(id)?.client?.name || 'Cliente',
      lastVisit: lastVisit?.toISOString() || null,
      daysSinceLastVisit: lastVisit ? daysSinceVisit(lastVisit, currentEndDay) : null,
      totalHistoricalAppointments: history?._count._all || 0,
      visitsInPeriod: active?._count._all || 0,
    };
  });
  const currentRetentionRate = calculateRate(retainedCurrentCount, previousClientIds.size);
  const previousRetentionRate = calculateRate(retainedPreviousCount, beforePreviousClientIds.size);
  const currentNewRate = calculateRate(newClientIds.size, currentClientIds.size);
  const previousNewRate = calculateRate(previousNewClientIds.size, previousClientIds.size);
  const currentReturningRate = calculateRate(returningClientIds.size, currentClientIds.size);
  const previousReturningRate = calculateRate(previousReturningClientIds.size, previousClientIds.size);
  const currentVisitsPerClient = currentClientIds.size ? totalCurrentVisits / currentClientIds.size : 0;
  const previousVisitsPerClient = previousClientIds.size ? totalPreviousVisits / previousClientIds.size : 0;

  return {
    totalUniqueClients: calculateMetricComparison(currentClientIds.size, previousClientIds.size),
    newClients: calculateMetricComparison(newClientIds.size, previousNewClientIds.size),
    returningClients: calculateMetricComparison(returningClientIds.size, previousReturningClientIds.size),
    retentionRate: calculateMetricComparison(currentRetentionRate, previousRetentionRate),
    newClientRate: calculateMetricComparison(currentNewRate, previousNewRate),
    returningClientRate: calculateMetricComparison(currentReturningRate, previousReturningRate),
    averageVisitsPerClient: calculateMetricComparison(currentVisitsPerClient, previousVisitsPerClient),
    inactiveClients: calculateMetricComparison(inactiveThresholdCounts[inactiveDays], previousInactiveCount),
    inactiveThresholdDays: inactiveDays,
    inactiveThresholdCounts,
    inactiveClientsList: segment === 'all' || segment === 'inactive' ? clients : [],
    clients: segment === 'new' || segment === 'returning' ? clients : [],
    segment,
    period: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
    revenueAvailable: false,
  };
}

export async function getDemandAnalyticsData(businessId, {
  startDate: sStr,
  endDate: eStr,
  timezone = 'UTC',
}) {
  const { startDate, endDate } = parseDateRange(sStr, eStr, timezone, 366);
  const [business, employees, blockedTimes, appointments] = await Promise.all([
    prisma.business.findFirst({
      where: { id: businessId, deletedAt: null },
      select: { businessHours: true, specialDays: true },
    }),
    prisma.user.findMany({
      where: { businessId, deletedAt: null },
      include: { schedules: { where: { deletedAt: null } } },
    }),
    prisma.blockedTime.findMany({
      where: { businessId, date: { gte: startDate, lte: endDate } },
    }),
    prisma.appointment.findMany({
      where: {
        businessId,
        deletedAt: null,
        businessClient: { is: { businessId, deletedAt: null } },
        date: { gte: startDate, lte: endDate },
      },
      include: {
        services: {
          include: {
            service: { select: { durationMin: true, cleaningTimeMin: true } },
          },
        },
      },
    }),
  ]);
  if (!business) {
    const err = new Error('Business not found');
    err.code = 'BUSINESS_NOT_FOUND';
    throw err;
  }

  const slots = new Map();
  for (let dayIndex = 0; dayIndex < orderedDays.length; dayIndex++) {
    for (let hour = 0; hour < 24; hour++) {
      const timeSlot = `${String(hour).padStart(2, '0')}:00`;
      slots.set(`${dayIndex}-${hour}`, {
        dayOfWeek: orderedDays[dayIndex],
        dayIndex,
        timeSlot,
        appointments: 0,
        completedAppointments: 0,
        canceledAppointments: 0,
        availableMinutes: 0,
        occupiedMinutes: 0,
        overlappingAssignedMinutes: 0,
        occupiedBeyondAvailabilityMinutes: 0,
        unallocatedAppointments: 0,
        occupancyRate: null,
      });
    }
  }

  const availabilityByEmployeeDay = new Map();
  const employeeIds = new Set(employees.map((employee) => employee.id));
  const day = DateTime.fromJSDate(startDate).setZone(timezone).startOf('day');
  const endDay = DateTime.fromJSDate(endDate).setZone(timezone).startOf('day');
  for (let currentDay = day; currentDay <= endDay; currentDay = currentDay.plus({ days: 1 })) {
    const dayOfWeek = orderedDays[currentDay.weekday % 7];
    const businessHours = business.businessHours?.[dayOfWeek];
    if (!businessHours?.open || !businessHours?.close || businessHours.closed) continue;

    const businessStart = parseHourToMinutes(businessHours.open);
    const businessEnd = parseHourToMinutes(businessHours.close);
    if (!Number.isFinite(businessStart) || !Number.isFinite(businessEnd) || businessEnd <= businessStart) continue;

    const dateKey = currentDay.toISODate();
    const dayBlocks = blockedTimes.filter((block) => (
      DateTime.fromJSDate(block.date).setZone(timezone).toISODate() === dateKey
    ));

    for (const employee of employees) {
      const workingIntervals = mergeMinuteIntervals(
        employee.schedules
          .filter((schedule) => schedule.dayOfWeek === dayOfWeek && !schedule.deletedAt)
          .map((schedule) => ({
            start: Math.max(businessStart, parseHourToMinutes(schedule.startTime)),
            end: Math.min(businessEnd, parseHourToMinutes(schedule.endTime)),
          }))
      );
      if (!workingIntervals.length) continue;

      const blocksForEmployee = mergeMinuteIntervals(
        dayBlocks
          .filter((block) => !block.userId || block.userId === employee.id)
          .map((block) => ({
            start: parseHourToMinutes(block.start),
            end: parseHourToMinutes(block.end),
          }))
      );
      const employeeDayKey = `${employee.id}|${dateKey}`;
      availabilityByEmployeeDay.set(employeeDayKey, { workingIntervals, blocksForEmployee });

      for (let hour = 0; hour < 24; hour++) {
        const slotStart = hour * 60;
        const slotEnd = slotStart + 60;
        const availableSegments = [];
        for (const interval of workingIntervals) {
          const start = Math.max(interval.start, slotStart);
          const end = Math.min(interval.end, slotEnd);
          if (end > start) availableSegments.push({ start, end });
        }
        const availableBeforeBlocks = sumIntervalMinutes(availableSegments);
        const blockedInSlot = getIntersectionMinutes(availableSegments, blocksForEmployee);
        slots.get(`${orderedDays.indexOf(dayOfWeek)}-${hour}`).availableMinutes += Math.max(0, availableBeforeBlocks - blockedInSlot);
      }
    }
  }

  const intervalsByEmployeeDay = new Map();
  let appointmentsWithLegacyServiceTiming = 0;
  for (const appointment of appointments) {
    const localDate = DateTime.fromJSDate(appointment.date).setZone(timezone);
    const dayIndex = localDate.weekday % 7;
    const startMinutes = appointment.startTimeMinutes;
    const startHour = Math.floor(startMinutes / 60);
    if (startHour >= 0 && startHour < 24) {
      const slot = slots.get(`${dayIndex}-${startHour}`);
      slot.appointments++;
      if (appointment.status === 'COMPLETED') slot.completedAppointments++;
      if (appointment.status === 'CANCELED') slot.canceledAppointments++;
    }
    if (appointment.status === 'CANCELED') continue;

    const serviceRows = appointment.services || [];
    const assignedEmployees = new Set(
      serviceRows
        .map((item) => item.userId || appointment.userId)
        .filter((userId) => userId && employeeIds.has(userId))
    );
    const dateKey = localDate.toISODate();
    const intervals = [];

    if (serviceRows.length === 0 && employeeIds.has(appointment.userId)) {
      intervals.push({
        userId: appointment.userId,
        start: appointment.startTimeMinutes,
        end: appointment.endTimeMinutes,
      });
    } else if (serviceRows.length > 0) {
      const allHaveStoredTimes = serviceRows.every((item) => (
        Number.isFinite(item.startTimeMinutes)
        && Number.isFinite(item.endTimeMinutes)
        && item.endTimeMinutes > item.startTimeMinutes
      ));
      if (allHaveStoredTimes) {
        for (const item of serviceRows) {
          const userId = item.userId || appointment.userId;
          if (employeeIds.has(userId)) intervals.push({ userId, start: item.startTimeMinutes, end: item.endTimeMinutes });
        }
        if (intervals.length < serviceRows.length && startHour >= 0 && startHour < 24) {
          slots.get(`${dayIndex}-${startHour}`).unallocatedAppointments++;
        }
      } else if (assignedEmployees.size === 1) {
        intervals.push({
          userId: [...assignedEmployees][0],
          start: appointment.startTimeMinutes,
          end: appointment.endTimeMinutes,
        });
        appointmentsWithLegacyServiceTiming++;
      } else {
        if (startHour >= 0 && startHour < 24) {
          slots.get(`${dayIndex}-${startHour}`).unallocatedAppointments++;
        }
        appointmentsWithLegacyServiceTiming++;
      }
    } else if (!employeeIds.has(appointment.userId) && startHour >= 0 && startHour < 24) {
      slots.get(`${dayIndex}-${startHour}`).unallocatedAppointments++;
    }

    for (const interval of intervals) {
      if (!Number.isFinite(interval.start) || !Number.isFinite(interval.end) || interval.end <= interval.start) continue;
      const key = `${interval.userId}|${dateKey}`;
      if (!intervalsByEmployeeDay.has(key)) intervalsByEmployeeDay.set(key, []);
      intervalsByEmployeeDay.get(key).push({ start: interval.start, end: interval.end });
    }
  }

  let overlappingAssignedMinutes = 0;
  let occupiedBeyondAvailabilityMinutes = 0;
  for (const [employeeDayKey, assignedIntervals] of intervalsByEmployeeDay) {
    const availability = availabilityByEmployeeDay.get(employeeDayKey);
    const employeeDaySegments = assignedIntervals;
    const dateKey = employeeDayKey.slice(employeeDayKey.lastIndexOf('|') + 1);
    const dayIndex = DateTime.fromISO(dateKey, { zone: timezone }).weekday % 7;
    for (let hour = 0; hour < 24; hour++) {
      const slotStart = hour * 60;
      const slotEnd = slotStart + 60;
      const segments = employeeDaySegments
        .map((interval) => ({
          start: Math.max(slotStart, interval.start),
          end: Math.min(slotEnd, interval.end),
        }))
        .filter((interval) => interval.end > interval.start);
      const mergedSegments = mergeMinuteIntervals(segments);
      const occupiedMinutes = sumIntervalMinutes(mergedSegments);
      const assignedMinutes = sumIntervalMinutes(segments);
      const slot = slots.get(`${dayIndex}-${hour}`);
      slot.occupiedMinutes += occupiedMinutes;
      const overlappingMinutes = Math.max(0, assignedMinutes - occupiedMinutes);
      slot.overlappingAssignedMinutes += overlappingMinutes;
      overlappingAssignedMinutes += overlappingMinutes;
      if (availability) {
        const scheduledSegments = [];
        for (const interval of availability.workingIntervals) {
          const start = Math.max(slotStart, interval.start);
          const end = Math.min(slotEnd, interval.end);
          if (end > start) scheduledSegments.push({ start, end });
        }
        const availableInSlot = Math.max(
          0,
          sumIntervalMinutes(scheduledSegments)
            - getIntersectionMinutes(scheduledSegments, availability.blocksForEmployee)
        );
        const beyondAvailability = Math.max(0, occupiedMinutes - availableInSlot);
        slot.occupiedBeyondAvailabilityMinutes += beyondAvailability;
        occupiedBeyondAvailabilityMinutes += beyondAvailability;
      } else {
        slot.occupiedBeyondAvailabilityMinutes += occupiedMinutes;
        occupiedBeyondAvailabilityMinutes += occupiedMinutes;
      }
    }
  }

  const result = [...slots.values()].map((slot) => ({
    ...slot,
    occupancyRate: slot.availableMinutes > 0
      ? Number(((slot.occupiedMinutes / slot.availableMinutes) * 100).toFixed(2))
      : null,
  }));
  const openHoursSet = new Set();
  for (const schedule of Object.values(business.businessHours || {})) {
    if (!schedule?.open || !schedule?.close || schedule.closed) continue;
    const openMinutes = parseHourToMinutes(schedule.open);
    const closeMinutes = parseHourToMinutes(schedule.close);
    if (!Number.isFinite(openMinutes) || !Number.isFinite(closeMinutes) || closeMinutes <= openMinutes) continue;
    for (let hour = Math.floor(openMinutes / 60); hour < Math.ceil(closeMinutes / 60) && hour < 24; hour++) {
      if (hour * 60 < closeMinutes && (hour + 1) * 60 > openMinutes) openHoursSet.add(hour);
    }
  }
  const openHours = [...openHoursSet].sort((a, b) => a - b);
  const coverageMessages = [];
  if (appointmentsWithLegacyServiceTiming > 0) {
    coverageMessages.push('Algunas citas históricas no guardan el horario exacto por servicio; se usan intervalos de cita cuando hay un solo profesional asignado y se excluyen asignaciones ambiguas.');
  }
  if (
    business.specialDays
    && typeof business.specialDays === 'object'
    && Object.keys(business.specialDays).length > 0
  ) {
    coverageMessages.push('Hay días especiales configurados, pero no se incluyen en la disponibilidad porque el formato almacenado no tiene reglas normalizadas para el cálculo.');
  }

  return {
    slots: result,
    openHours,
    overlappingAssignedMinutes,
    occupiedBeyondAvailabilityMinutes,
    dataCoverage: {
      appointmentsWithLegacyServiceTiming,
      message: coverageMessages.length ? coverageMessages.join(' ') : null,
    },
    period: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
  };
}
