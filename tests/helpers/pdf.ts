/**
 * Builds a minimal valid PDF with one page per provided text string.
 * Used by tests to exercise PDF receipt conversion without binary fixtures.
 */
export function createTestPdf(pageTexts: string[]): Buffer {
	const pageCount = pageTexts.length;
	const firstPageObj = 3;
	const firstContentObj = firstPageObj + pageCount;
	const fontObj = firstContentObj + pageCount;
	const totalObjects = fontObj;

	const objects: string[] = [];
	const kids = pageTexts
		.map((_, index) => `${firstPageObj + index} 0 R`)
		.join(' ');
	objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
	objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`;

	pageTexts.forEach((text, index) => {
		const pageObj = firstPageObj + index;
		const contentObj = firstContentObj + index;
		const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
		const stream = `BT /F1 16 Tf 20 100 Td (${escaped}) Tj ET`;
		objects[pageObj] =
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] ` +
			`/Resources << /Font << /F1 ${fontObj} 0 R >> >> /Contents ${contentObj} 0 R >>`;
		objects[contentObj] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
	});
	objects[fontObj] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

	let pdf = '%PDF-1.4\n';
	const offsets: number[] = [0];
	for (let i = 1; i <= totalObjects; i++) {
		offsets.push(Buffer.byteLength(pdf));
		pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
	}
	const xrefOffset = Buffer.byteLength(pdf);
	pdf += `xref\n0 ${totalObjects + 1}\n`;
	pdf += '0000000000 65535 f \n';
	for (let i = 1; i <= totalObjects; i++) {
		pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
	}
	pdf += `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(pdf, 'binary');
}
