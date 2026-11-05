
import ExcelJS from 'exceljs';

export async function exportBusinesses(businesses, res) {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('کسب‌وکارهای شیراز');

    sheet.columns = [
        { header: 'نام کسب‌وکار', key: 'name', width: 30 },
        { header: 'دسته‌بندی', key: 'category', width: 22 },
        { header: 'شهر', key: 'city', width: 18 },
        { header: 'آدرس', key: 'address', width: 42 },
        { header: 'تلفن', key: 'phone', width: 20 },
        { header: 'وب‌سایت', key: 'website', width: 32 },
        { header: 'منبع', key: 'source', width: 20 },
        { header: 'لینک منبع', key: 'sourceUrl', width: 40 },
        { header: 'وضعیت تأیید', key: 'verificationStatus', width: 18 }
    ];

    sheet.addRows(
        businesses.map(business => ({
            name: business.name,
            category: business.category,
            city: business.city,
            address: business.address,
            phone: business.phone,
            website: business.website,
            source: business.source,
            sourceUrl: business.sourceUrl,
            verificationStatus: business.verificationStatus
        }))
    );

    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.autoFilter = {
        from: 'A1',
        to: 'I1'
    };

    sheet.getRow(1).font = { bold: true };

    res.status(200);
    res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
        'Content-Disposition',
        'attachment; filename="shiraz-businesses.xlsx"'
    );

    await workbook.xlsx.write(res);
    res.end();
}
