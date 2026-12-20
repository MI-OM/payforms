import { ForbiddenException } from '@nestjs/common';
import { ContactQrCodeService } from './contact-qr-code.service';
import { QrScanSession } from '../entities/qr-scan-session.entity';

describe('ContactQrCodeService scan sessions', () => {
  let service: ContactQrCodeService;
  let scanSessionRepository: any;
  let scanRepository: any;

  const buildService = () => {
    scanSessionRepository = {
      findOne: jest.fn(),
      create: jest.fn((v) => v),
      save: jest.fn(async (v) => ({ id: 'sess-1', ...v })),
      update: jest.fn(),
    };
    scanRepository = {
      findOne: jest.fn(),
      create: jest.fn((v) => v),
      save: jest.fn(async (v) => v),
      count: jest.fn(),
    };

    service = new ContactQrCodeService(
      {} as any, // qrCodeRepository
      scanRepository,
      scanSessionRepository,
      {} as any, // contactRepository
      {} as any, // paymentRepository
      {} as any, // submissionRepository
    );
  };

  const activeSession = (overrides: Partial<QrScanSession> = {}): QrScanSession =>
    ({
      id: 'sess-1',
      organization_id: 'org-1',
      created_by_user_id: 'user-1',
      status: 'ACTIVE',
      starts_at: new Date(),
      expires_at: null,
      ended_at: null,
      ...overrides,
    }) as QrScanSession;

  beforeEach(buildService);

  describe('getActiveSession', () => {
    it('returns null when no active session exists', async () => {
      scanSessionRepository.findOne.mockResolvedValue(null);
      await expect(service.getActiveSession('org-1')).resolves.toBeNull();
    });

    it('returns the active session', async () => {
      scanSessionRepository.findOne.mockResolvedValue(activeSession());
      const session = await service.getActiveSession('org-1');
      expect(session?.id).toBe('sess-1');
    });

    it('lazily ends an expired session and returns null', async () => {
      const expired = activeSession({ expires_at: new Date(Date.now() - 1000) });
      scanSessionRepository.findOne
        .mockResolvedValueOnce(expired) // getActiveSession lookup
        .mockResolvedValueOnce(expired) // endSession lookup
        .mockResolvedValue(null);

      const result = await service.getActiveSession('org-1');
      expect(result).toBeNull();
      expect(scanSessionRepository.update).toHaveBeenCalledWith(
        { id: 'sess-1' },
        expect.objectContaining({ status: 'ENDED' }),
      );
    });
  });

  describe('startSession', () => {
    it('creates a session with optional TTL', async () => {
      scanSessionRepository.findOne.mockResolvedValue(null);
      const before = Date.now();
      const session = await service.startSession('org-1', 'user-1', 60);
      expect(session.status).toBe('ACTIVE');
      expect(session.expires_at!.getTime()).toBeGreaterThan(before);
    });

    it('returns the existing active session instead of duplicating', async () => {
      scanSessionRepository.findOne.mockResolvedValue(activeSession());
      const session = await service.startSession('org-1', 'user-1');
      expect(session.id).toBe('sess-1');
      expect(scanSessionRepository.save).not.toHaveBeenCalled();
    });
  });

  describe('endSession', () => {
    it('marks the active session ended', async () => {
      scanSessionRepository.findOne.mockResolvedValue(activeSession());
      const result = await service.endSession('org-1');
      expect(result.ended).toBe(true);
      expect(scanSessionRepository.update).toHaveBeenCalledWith(
        { id: 'sess-1' },
        expect.objectContaining({ status: 'ENDED', ended_at: expect.any(Date) }),
      );
    });

    it('reports ended:false when nothing is active', async () => {
      scanSessionRepository.findOne.mockResolvedValue(null);
      await expect(service.endSession('org-1')).resolves.toEqual({ ended: false });
    });
  });

  describe('requireActiveSession', () => {
    it('throws ForbiddenException when no session is active', async () => {
      scanSessionRepository.findOne.mockResolvedValue(null);
      await expect(service.requireActiveSession('org-1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('returns the session when active', async () => {
      scanSessionRepository.findOne.mockResolvedValue(activeSession());
      const session = await service.requireActiveSession('org-1');
      expect(session.id).toBe('sess-1');
    });
  });

  describe('wasScannedInSession', () => {
    it('returns the prior scan when one exists', async () => {
      const prior = { id: 'scan-1', scanned_at: new Date() };
      scanRepository.findOne.mockResolvedValue(prior);
      await expect(service.wasScannedInSession('sess-1', 'qr-1')).resolves.toBe(prior);
      expect(scanRepository.findOne).toHaveBeenCalledWith({
        where: { scan_session_id: 'sess-1', qr_code_id: 'qr-1' },
        order: { scanned_at: 'ASC' },
      });
    });
  });
});
