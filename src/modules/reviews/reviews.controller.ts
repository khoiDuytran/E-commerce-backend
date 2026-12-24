import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { RolesGuard } from '../../auth/passport/roles.guard.js';
import { UserRole } from '../../common/enums/user-role.enum.js';
import { Public, Roles } from '../../decorator/customize.js';
import { CreateReviewDto } from './dto/create-review.dto.js';
import {
  UpdateReviewDto,
  UpdateReviewVisibilityDto,
} from './dto/update-review.dto.js';
import { ReviewsService } from './reviews.service.js';

interface AuthenticatedRequest {
  user: { _id: string; role: UserRole };
}

@Controller('reviews')
export class ReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @Public()
  @Get('product/:productId')
  findByProduct(
    @Param('productId') productId: string,
    @Query('current') current: string,
    @Query('pageSize') pageSize: string,
  ) {
    return this.reviewsService.findByProduct(productId, +current, +pageSize);
  }

  // Đánh giá của user hiện tại cho các sản phẩm trong `products`
  @Get('me')
  findMine(
    @Req() req: AuthenticatedRequest,
    @Query() query: Record<string, unknown>,
  ) {
    return this.reviewsService.findMine(req.user._id, query);
  }

  @Get('admin/all')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  findAllForAdmin(
    @Query() query: Record<string, unknown>,
    @Query('current') current: string,
    @Query('pageSize') pageSize: string,
  ) {
    return this.reviewsService.findAllForAdmin(query, +current, +pageSize);
  }

  @Post()
  create(@Req() req: AuthenticatedRequest, @Body() dto: CreateReviewDto) {
    return this.reviewsService.create(req.user._id, dto);
  }

  @Patch()
  update(@Req() req: AuthenticatedRequest, @Body() dto: UpdateReviewDto) {
    return this.reviewsService.update(req.user._id, dto);
  }

  @Patch(':id/visibility')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  setVisibility(
    @Param('id') id: string,
    @Body() dto: UpdateReviewVisibilityDto,
  ) {
    return this.reviewsService.setVisibility(id, dto.isHidden);
  }
}
