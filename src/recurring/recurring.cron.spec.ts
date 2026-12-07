import { RecurringCron } from './recurring.cron';
import { RecurringService } from './recurring.service';

describe('recurring recovery on startup', () => {
  afterEach(() => jest.useRealTimers());

  it('returns immediately at boot and shares the same cutoff with overlapping cron calls', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2027-01-31T23:01:00Z'));
    let finish!: (value: never[]) => void;
    const pending = new Promise<never[]>(resolve => { finish = resolve; });
    const processAllDue = jest.fn().mockReturnValue(pending);
    const cron = new RecurringCron({ processAllDue } as unknown as RecurringService);
    expect(cron.onApplicationBootstrap()).toBeUndefined();
    expect(processAllDue).not.toHaveBeenCalled();
    jest.advanceTimersByTime(0);
    const scheduled = cron.handleDailyRecurring();
    expect(processAllDue).toHaveBeenCalledTimes(1);
    finish([]);
    await scheduled;
    await cron.onModuleDestroy();
  });

  it('queues the new day when a 05:59 startup is still processing at 06:00 WIB', async () => {
    const before = new Date('2027-01-31T22:59:59Z');
    const after = new Date('2027-01-31T23:00:00Z');
    jest.useFakeTimers().setSystemTime(before);
    let finish!: (value: never[]) => void;
    const pending = new Promise<never[]>(resolve => { finish = resolve; });
    const processAllDue = jest.fn().mockReturnValueOnce(pending).mockResolvedValue([]);
    const cron = new RecurringCron({ processAllDue } as unknown as RecurringService);
    cron.onApplicationBootstrap();
    jest.advanceTimersByTime(0);
    jest.setSystemTime(after);
    const scheduled = cron.handleDailyRecurring();
    expect(processAllDue.mock.calls).toEqual([[before]]);
    finish([]);
    await scheduled;
    expect(processAllDue.mock.calls).toEqual([[before], [after]]);
    await cron.onModuleDestroy();
  });
});
