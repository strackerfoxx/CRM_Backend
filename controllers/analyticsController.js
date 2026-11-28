import * as analyticsService from '../services/analyticsService.js';

export async function getOverview(req, res) {
  try {
    const { businessId } = req.user;
    const { startDate, endDate, timezone } = req.query;

    const overview = await analyticsService.getOverviewData(businessId, {
      startDate,
      endDate,
      timezone,
    });

    return res.status(200).json(overview);
  } catch (error) {
    if (
      error.code === 'INVALID_DATES' ||
      error.code === 'INVALID_TIMEZONE' ||
      error.code === 'DATE_RANGE_EXCEEDED'
    ) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Error in getOverview controller:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

export async function getAppointmentsOverTime(req, res) {
  try {
    const { businessId } = req.user;
    const { startDate, endDate, interval, timezone } = req.query;

    const data = await analyticsService.getAppointmentsOverTimeData(businessId, {
      startDate,
      endDate,
      interval,
      timezone,
    });

    return res.status(200).json(data);
  } catch (error) {
    if (
      error.code === 'INVALID_DATES' ||
      error.code === 'INVALID_TIMEZONE' ||
      error.code === 'INVALID_INTERVAL' ||
      error.code === 'DATE_RANGE_EXCEEDED'
    ) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Error in getAppointmentsOverTime controller:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

export async function getTopServices(req, res) {
  try {
    const { businessId } = req.user;
    const { startDate, endDate, limit, sortBy, timezone } = req.query;

    const data = await analyticsService.getTopServicesData(businessId, {
      startDate,
      endDate,
      limit,
      sortBy,
      timezone,
    });

    return res.status(200).json(data);
  } catch (error) {
    if (
      error.code === 'INVALID_DATES' ||
      error.code === 'INVALID_TIMEZONE' ||
      error.code === 'INVALID_LIMIT' ||
      error.code === 'INVALID_SORT' ||
      error.code === 'DATE_RANGE_EXCEEDED'
    ) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Error in getTopServices controller:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

export async function getClientAnalytics(req, res) {
  try {
    const { businessId } = req.user;
    const { startDate, endDate, timezone, limit, segment, inactiveDays } = req.query;
    const data = await analyticsService.getClientsAnalyticsData(businessId, {
      startDate,
      endDate,
      timezone,
      limit,
      segment,
      inactiveDays,
    });
    return res.status(200).json(data);
  } catch (error) {
    if (
      error.code === 'INVALID_DATES' ||
      error.code === 'INVALID_TIMEZONE' ||
      error.code === 'DATE_RANGE_EXCEEDED' ||
      error.code === 'INVALID_LIMIT' ||
      error.code === 'INVALID_SEGMENT' ||
      error.code === 'INVALID_INACTIVE_DAYS'
    ) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Error in getClientAnalytics controller:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

export async function getDemandAnalytics(req, res) {
  try {
    const { businessId } = req.user;
    const { startDate, endDate, timezone } = req.query;
    const data = await analyticsService.getDemandAnalyticsData(businessId, {
      startDate,
      endDate,
      timezone,
    });
    return res.status(200).json(data);
  } catch (error) {
    if (
      error.code === 'INVALID_DATES' ||
      error.code === 'INVALID_TIMEZONE' ||
      error.code === 'DATE_RANGE_EXCEEDED'
    ) {
      return res.status(400).json({ error: error.message });
    }
    if (error.code === 'BUSINESS_NOT_FOUND') {
      return res.status(404).json({ error: error.message });
    }
    console.error('Error in getDemandAnalytics controller:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

export async function getEmployeeAnalytics(req, res) {
  try {
    const { businessId } = req.user;
    const { startDate, endDate, userId, timezone } = req.query;

    const data = await analyticsService.getEmployeeAnalyticsData(businessId, {
      startDate,
      endDate,
      userId,
      timezone,
    });

    return res.status(200).json(data);
  } catch (error) {
    if (
      error.code === 'INVALID_DATES' ||
      error.code === 'INVALID_TIMEZONE' ||
      error.code === 'UNAUTHORIZED_EMPLOYEE' ||
      error.code === 'DATE_RANGE_EXCEEDED'
    ) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Error in getEmployeeAnalytics controller:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
