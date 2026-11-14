
import ExcelJS from 'exceljs';

// تبدیل تاریخ میلادی به شمسی
function formatJalaliDate(value) {
    if (!value) return '';

    const date = value instanceof Date ? value : new Date(value);

    if (Number.isNaN(date.getTime())) return '';

    return new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        timeZone: 'Asia/Tehran'
    }).format(date);
}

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
        { header: 'وضعیت تأیید', key: 'verificationStatus', width: 18 },
        { header: 'تاریخ ثبت', key: 'createdAt', width: 18 }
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
            verificationStatus: business.verificationStatus,
            createdAt: formatJalaliDate(business.createdAt)
        }))
    );

    sheet.views = [{ state: 'frozen', ySplit: 1 }];

    sheet.autoFilter = {
        from: 'A1',
        to: 'J1'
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
