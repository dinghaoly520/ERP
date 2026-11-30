import {
  Body,
  Controller,
  Get,
  Post,
  Res,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { FilesInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { ExportTenderWriteDto, ExportAnnouncementDto, ExportNotificationLetterDto, ExportDirectFilingDto, ExportDirectTalkReportDto } from './tender-write.dto';
import { ImportAutofillDto } from './import-autofill.dto';
import { AnnouncementImportAutofillDto } from './announcement-import-autofill.dto';
import { TenderWriteService } from './tender-write.service';
import { Roles } from '../common/decorators/roles.decorator';
import { normalizeMultipartFilename } from '../common/filename-encoding.util';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ApiOperation } from '@nestjs/swagger';

@Roles('leader', 'admin', 'staff')
@Controller('tender-write')
export class TenderWriteController {
  constructor(private readonly tenderWriteService: TenderWriteService) {}

  @Post('export')
  @ApiOperation({ summary: '导出采购文件' })
  async export(
    @Body() dto: ExportTenderWriteDto,
    @CurrentUser() user: { sub?: string },
    @Res() res: Response,
  ) {
    const { buffer, fileName, mimeType, format } =
      await this.tenderWriteService.exportDocument(dto, user);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    );
    res.setHeader('Content-Type', mimeType);
    // 实际导出格式标记：选 pdf 但服务器无 LibreOffice 回退 docx 时，前端据此提示
    res.setHeader('X-Export-Format', format);
    res.send(buffer);
  }

  @Post('export-announcement')
  @ApiOperation({ summary: '导出公告文档' })
  async exportAnnouncement(
    @Body() dto: ExportAnnouncementDto,
    @CurrentUser() user: { sub?: string },
    @Res() res: Response,
  ) {
    const { buffer, fileName } = await this.tenderWriteService.exportAnnouncement(
      dto,
      user,
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    res.send(buffer);
  }

  /** 生成公告 docx + 全文文本/正文 HTML（供项目管理公告发布向导：正文优先取 contentHtml
   *  ——表格保结构；textContent 供要素预检等纯文本消费方） */
  @Post('build-announcement')
  @ApiOperation({ summary: '生成公告文档' })
  async buildAnnouncement(
    @Body() dto: ExportAnnouncementDto,
    @CurrentUser() user: { sub?: string },
  ) {
    const { buffer, fileName, textContent, contentHtml } =
      await this.tenderWriteService.buildAnnouncementWithContent(dto, user);
    return {
      bufferBase64: buffer.toString('base64'),
      fileName,
      textContent,
      contentHtml,
    };
  }

  /** 生成《直接采购备案表》docx（附件6）：供 09 备案表编写弹窗渲染并上传到阶段 */
  /** 生成《直接采购商谈报告》docx（2026-11-18）：直接采购开标确认第三区块表单 */
  @Post('build-direct-talk-report')
  @ApiOperation({ summary: '生成直接采购商谈报告' })
  async buildDirectTalkReport(
    @Body() dto: ExportDirectTalkReportDto,
  ) {
    const { buffer, fileName } = await this.tenderWriteService.buildDirectTalkReport(dto);
    return {
      bufferBase64: buffer.toString('base64'),
      fileName,
    };
  }

  @Post('build-direct-filing')
  @ApiOperation({ summary: '生成直接采购备案表' })
  async buildDirectFiling(
    @Body() dto: ExportDirectFilingDto,
    @CurrentUser() user: { sub?: string },
  ) {
    const { buffer, fileName } = await this.tenderWriteService.buildDirectFiling(
      dto,
      user,
    );
    return {
      bufferBase64: buffer.toString('base64'),
      fileName,
    };
  }

  @Post('import-autofill')
  @ApiOperation({ summary: '导入采购文件自动回填' })
  @UseInterceptors(
    FilesInterceptor('files', 10, {
      limits: { fileSize: 20 * 1024 * 1024 },
    }),
  )
  async importAutofill(
    @Body() dto: ImportAutofillDto,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    if (!files || files.length === 0) {
      throw new BadRequestException('请至少上传一个文件。');
    }

    return this.tenderWriteService.importAutofill(
      dto.documentType,
      files.map((f) => ({
        buffer: f.buffer,
        // Multer encodes multipart filenames as Latin1; convert back to UTF-8
        originalname: normalizeMultipartFilename(f.originalname),
      })),
    );
  }

  /** 公告导入识别（2026-11-03）：与采购文件导入识别同链路——上传文件按当前公告
   *  类别（×采购方式）的字段表识别，前端逐字段确认后回填公告草稿。 */
  @Post('announcement-import-autofill')
  @ApiOperation({ summary: '导入公告自动识别回填' })
  @UseInterceptors(
    FilesInterceptor('files', 10, {
      limits: { fileSize: 20 * 1024 * 1024 },
    }),
  )
  async announcementImportAutofill(
    @Body() dto: AnnouncementImportAutofillDto,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    // 2026-11-12 用户裁定（流程互换）：邀请招标/直接采购不发布采购公告（同 exportAnnouncement
    // 防线）；谈判采购已改发公告，导入识别正常开放
    if (dto.category === 'procurement_document' && (dto.tenderType === 'INVITED_BIDDING' || dto.tenderType === 'SINGLE_SOURCE')) {
      throw new BadRequestException({
        error: '该采购方式不发布采购公告，无对应公告字段可识别',
        code: 'INVITED_NO_PROCUREMENT_NOTICE',
      });
    }
    if (!files || files.length === 0) {
      throw new BadRequestException('请至少上传一个文件。');
    }
    return this.tenderWriteService.announcementImportAutofill(
      dto.category,
      dto.tenderType,
      files.map((f) => ({
        buffer: f.buffer,
        originalname: normalizeMultipartFilename(f.originalname),
      })),
    );
  }

  @Post('import-winning-bid')
  @ApiOperation({ summary: '导入定标审批表' })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 20 * 1024 * 1024 },
    }),
  )
  async importWinningBid(
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('请上传定标审批表文件。');
    }

    return this.tenderWriteService.importWinningBidFromBuffer(
      file.buffer,
      // multipart 文件名 latin1 铁律：条件式安全版（§五.4-2 收口）
      normalizeMultipartFilename(file.originalname),
    );
  }

  @Post('extract-notification-data')
  @ApiOperation({ summary: '提取中标通知书数据' })
  @UseInterceptors(
    FileInterceptor('file', {
      // 定标审批表为扫描件——与全库单文件统一上限 500MB 对齐（2026-11-05）
      limits: { fileSize: 500 * 1024 * 1024 },
    }),
  )
  async extractNotificationData(
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('请上传定标审批表文件。');
    }

    const originalName = file.originalname
      ? normalizeMultipartFilename(file.originalname)
      : undefined;
    return this.tenderWriteService.extractNotificationDataFromBuffer(
      file.buffer,
      originalName,
    );
  }

  @Post('export-notification')
  @ApiOperation({ summary: '导出中标通知书' })
  async exportNotification(
    @Body() dto: ExportNotificationLetterDto,
    @CurrentUser() user: { sub?: string },
    @Res() res: Response,
  ) {
    const { buffer, fileName } =
      await this.tenderWriteService.exportNotificationLetter(dto, user);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    res.send(buffer);
  }

  @Post('export-notification-ledger')
  @ApiOperation({ summary: '导出中标通知书台账' })
  async exportNotificationLedger(
    @Body() dto: ExportNotificationLetterDto,
    @CurrentUser() user: { sub?: string },
    @Res() res: Response,
  ) {
    const { buffer, fileName } =
      await this.tenderWriteService.exportNotificationLedger(dto);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.send(buffer);
  }

  @Get('notification-ledger')
  @ApiOperation({ summary: '中标通知书台账' })
  async getNotificationLedger() {
    return this.tenderWriteService.getNotificationLedger();
  }

  @Post('notification-ledger')
  @ApiOperation({ summary: '更新并导出中标通知书台账' })
  async updateNotificationLedger(
    @Body() dto: { rows: unknown[][] },
    @Res() res: Response,
  ) {
    const { buffer, fileName } =
      await this.tenderWriteService.updateAndExportNotificationLedger(dto.rows);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.send(buffer);
  }
}
