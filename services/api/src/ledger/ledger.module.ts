import { Module } from '@nestjs/common';
import { LedgerService } from './ledger.service.js';

/** Internal module: no HTTP routes. Business modules inject LedgerService (spec ch. 19). */
@Module({
  providers: [LedgerService],
  exports: [LedgerService],
})
export class LedgerModule {}
