import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { BOOLEAN_VALUES } from './utils.js';
import { DEFAULT_PAGE_SIZE, parseListQuery } from './list-query.js';

describe('parseListQuery', () => {
  it('tách tham số riêng khỏi aqp, escape search và làm sạch filter', () => {
    const result = parseListQuery(
      {
        search: ' a.(b) ',
        status: 'open',
        $where: 'sleep(1000)',
        isActive: 'true',
        current: '2',
        pageSize: '5',
      },
      2,
      5,
      { allowedValues: { isActive: BOOLEAN_VALUES }, params: { status: ['open'] } },
    );
    expect(result.filter).toEqual({ isActive: true });
    expect(result.params).toEqual({ status: 'open' });
    expect(result.searchRegex).toEqual(/a\.\(b\)/i);
    expect(result.searchRegex!.test('xa.(b)y')).toBe(true);
    expect(result.searchRegex!.test('axb')).toBe(false);
    expect({ page: result.page, size: result.size, skip: result.skip }).toEqual({
      page: 2,
      size: 5,
      skip: 5,
    });
  });

  it('khoảng ngày thành createdAt, cận trên không tính', () => {
    const { filter } = parseListQuery(
      {
        createdFrom: '2026-12-01T00:00:00+07:00',
        createdTo: '2026-12-08T00:00:00+07:00',
      },
      1,
      10,
      { createdAtRange: true },
    );
    expect(filter).toEqual({
      createdAt: {
        $gte: new Date('2026-11-30T17:00:00Z'),
        $lt: new Date('2026-12-07T17:00:00Z'),
      },
    });
  });

  it('bỏ field ẩn khỏi filter và sort, rồi dùng sort mặc định', () => {
    const { filter, sort } = parseListQuery(
      { costPrice: '>100', sort: '-costPrice', name: 'ao' },
      1,
      10,
      { hiddenFields: ['costPrice'], defaultSort: { createdAt: -1 } },
    );
    expect(filter).toEqual({ name: 'ao' });
    expect(sort).toEqual({ createdAt: -1 });
  });

  it('giữ sort client gửi, phân trang mặc định và giới hạn pageSize', () => {
    const custom = parseListQuery({ sort: 'name' }, NaN, NaN, {
      defaultSort: { createdAt: -1 },
    });
    expect(custom.sort).toEqual({ name: 1 });
    expect({ page: custom.page, size: custom.size }).toEqual({
      page: 1,
      size: DEFAULT_PAGE_SIZE,
    });
    expect(parseListQuery({}, 1, 5000).size).toBe(100);
  });

  it.each([
    ['regex do client gửi', { name: '/(a+)+$/' }, {}],
    ['enum/boolean sai', { isActive: 'abc' }, { allowedValues: { isActive: BOOLEAN_VALUES } }],
    ['tham số riêng sai', { status: 'xyz' }, { params: { status: ['open'] } }],
    ['id sai định dạng', { category: 'abc' }, { idFields: ['category'] }],
    [
      'khoảng ngày ngược',
      { createdFrom: '2026-12-08', createdTo: '2026-12-01' },
      { createdAtRange: true },
    ],
    ['search gửi 2 lần', { search: ['a', 'b'] }, {}],
  ])('báo 400 khi %s', (_name, query, options) => {
    expect(() => parseListQuery(query, 1, 10, options as any)).toThrow(
      BadRequestException,
    );
  });

  it('không đọc khoảng ngày khi service không bật createdAtRange', () => {
    const { filter } = parseListQuery({ createdFrom: '2026-12-01' }, 1, 10);
    expect(filter).toEqual({});
  });
});
