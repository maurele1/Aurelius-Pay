import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  Access,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { uuid } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import { ActivityService } from './activity.service.js';
import { FavoritesService } from './favorites.service.js';

const activitySchema = z.strictObject({
  direction: z.enum(['IN', 'OUT']).optional(),
  state: z.enum(['COMPLETED', 'PENDING', 'FAILED', 'CANCELLED']).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const favoriteSchema = z
  .strictObject({
    beneficiary_lookup_id: uuid.optional(),
    order_id: uuid.optional(),
    nickname: z.string().trim().min(1).max(40).optional(),
  })
  .refine((v) => (v.beneficiary_lookup_id === undefined) !== (v.order_id === undefined), {
    message: 'Give exactly one of beneficiary_lookup_id and order_id',
    path: ['beneficiary_lookup_id'],
  });

const renameSchema = z.strictObject({
  // null removes the label; the favorite then shows the verified name.
  nickname: z.string().trim().min(1).max(40).nullable(),
});

/** Routes the customer app needs around payments: activity, limits, favorites (ADR-0004). */
@Controller()
export class CustomerController {
  constructor(
    private readonly activity: ActivityService,
    private readonly favorites: FavoritesService,
  ) {}

  @Get('accounts/:id/activity')
  @Access('session')
  list(@Param('id') id: string, @Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    const input = parseBody(activitySchema, query);
    return this.activity.activity(requireSession(principal).userId, parseBody(uuid, id), {
      direction: input.direction,
      state: input.state,
      from: input.from ? new Date(input.from) : undefined,
      to: input.to ? new Date(input.to) : undefined,
      cursor: input.cursor,
      limit: input.limit,
    });
  }

  @Get('accounts/:id/limits')
  @Access('session')
  limits(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.activity.limits(requireSession(principal).userId, parseBody(uuid, id));
  }

  @Get('favorites')
  @Access('session')
  listFavorites(@CurrentPrincipal() principal: Principal) {
    return this.favorites.list(requireSession(principal).userId);
  }

  @Post('favorites')
  @Access('session')
  async addFavorite(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) res: Response,
  ) {
    const input = parseBody(favoriteSchema, body);
    const result = await this.favorites.add(requireSession(principal).userId, {
      beneficiaryLookupId: input.beneficiary_lookup_id,
      orderId: input.order_id,
      nickname: input.nickname,
    });
    res.status(result.created ? 201 : 200);
    return result.favorite;
  }

  @Patch('favorites/:id')
  @Access('session')
  renameFavorite(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
  ) {
    const input = parseBody(renameSchema, body);
    return this.favorites.rename(
      requireSession(principal).userId,
      parseBody(uuid, id),
      input.nickname,
    );
  }

  @Delete('favorites/:id')
  @Access('session')
  @HttpCode(204)
  async removeFavorite(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    await this.favorites.remove(requireSession(principal).userId, parseBody(uuid, id));
  }
}
