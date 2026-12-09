import fs from "node:fs";
import XLSX from "xlsx";

// SheetJS's maintained ESM build requires an explicit filesystem adapter.
XLSX.set_fs(fs);

export default XLSX;
