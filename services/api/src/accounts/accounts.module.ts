import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module.js';
import { AccountsController } from './accounts.controller.js';
import { AccountsService } from './accounts.service.js';
import { CountriesController } from './countries.controller.js';
import { CountriesService } from './countries.service.js';

@Module({
  imports: [LedgerModule],
  controllers: [AccountsController, CountriesController],
  providers: [AccountsService, CountriesService],
  exports: [AccountsService, CountriesService],
})
export class AccountsModule {}
