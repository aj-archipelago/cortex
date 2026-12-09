"""Document conversion logic - handles both URI and stream-based conversions."""

import logging
import re
import tempfile
import os
import urllib.parse
from pathlib import Path
import shutil
from converter import DocumentConverter
from safe_download import download_document, MAX_DOCUMENT_BYTES

SAFE_EXTENSION_RE = re.compile(r"^\.[a-z0-9]{1,16}$")
MAX_OUTPUT_STEM_UTF8_BYTES = 120


def safe_filename(filename):
    if not isinstance(filename, str):
        raise ValueError("A document filename is required")
    filename = filename.replace("\\", "/").rsplit("/", 1)[-1]
    if not filename or filename in (".", "..") or len(filename.encode("utf-8")) > 240 or any(ord(c) < 32 or ord(c) == 127 for c in filename) or '"' in filename:
        raise ValueError("Invalid document filename")
    return filename


def _truncate_utf8(text: str, max_bytes: int) -> str:
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    return encoded[:max_bytes].decode("utf-8", errors="ignore").rstrip(" ._-")


def prepare_conversion_filenames(raw_filename: str, *, unquote_url: bool = False) -> tuple[str, str]:
    """
    Derive a short ASCII temp input filename (preserving the extension for
    LibreOffice) and a bounded, safe output PDF filename.

    For URI inputs, URL-decodes percent-encoded basenames (e.g. Arabic names
    whose %XX encoding exceeds 240 bytes) before extracting the extension and
    display stem. For stream uploads, preserves strict filename validation
    while still tolerating long valid UTF-8 names.
    """
    if not isinstance(raw_filename, str):
        raise ValueError("A document filename is required")

    candidate = raw_filename.replace("\\", "/").rsplit("/", 1)[-1]
    if unquote_url:
        candidate = urllib.parse.unquote(candidate)
        candidate = candidate.replace("\\", "/").rsplit("/", 1)[-1]
        candidate = "".join(
            c for c in candidate if ord(c) >= 32 and ord(c) != 127 and c != '"'
        ).strip()
    else:
        if (
            not candidate
            or candidate in (".", "..")
            or any(ord(c) < 32 or ord(c) == 127 for c in candidate)
            or '"' in candidate
        ):
            raise ValueError("Invalid document filename")

    if not candidate or candidate in (".", ".."):
        candidate = "document.pdf"

    suffix = Path(candidate).suffix.lower()
    if not SAFE_EXTENSION_RE.match(suffix):
        suffix = ""

    raw_stem = candidate[: -len(suffix)] if suffix else candidate
    clean_stem = "".join(
        c for c in raw_stem if ord(c) >= 32 and ord(c) != 127 and c not in ('"', "/", "\\")
    ).strip(" .")
    if not clean_stem or clean_stem in (".", ".."):
        clean_stem = "document"
    bounded_stem = _truncate_utf8(clean_stem, MAX_OUTPUT_STEM_UTF8_BYTES) or "document"

    temp_input_name = f"document{suffix}" if suffix else "document.pdf"
    output_filename = f"{bounded_stem}.pdf"
    return temp_input_name, output_filename


async def convert_from_uri(uri: str) -> dict:
    """
    Convert a document from a URI to PDF.
    
    Args:
        uri: URL of the document to convert
        
    Returns:
        dict with 'success', 'data' (PDF bytes), 'filename', or 'error' keys
    """
    try:
        converter = DocumentConverter()
        
        logging.info("Downloading document for conversion")
        
        # Parse filename from URI safely (handles long percent-encoded Unicode names)
        parsed_url = urllib.parse.urlparse(uri)
        temp_filename, output_filename = prepare_conversion_filenames(
            os.path.basename(parsed_url.path) or "document.pdf",
            unquote_url=True,
        )
        
        # Create temporary directory for processing
        temp_dir = tempfile.mkdtemp()
        
        try:
            # Download file
            input_path = os.path.join(temp_dir, temp_filename)
            
            try:
                await download_document(uri, input_path)
            except Exception as e:
                logging.error(f"Failed to download file: {str(e)}")
                return {
                    "success": False,
                    "error": "Failed to download document",
                    "details": str(e)
                }
            
            logging.info(f"Document downloaded to: {input_path}")
            
            # Check if file extension is supported
            file_ext = Path(input_path).suffix.lower()
            if not converter.is_supported_format(file_ext):
                return {
                    "success": False,
                    "error": "Unsupported file format",
                    "format": file_ext,
                    "supported_formats": converter.get_supported_formats()
                }
            
            # Convert to PDF
            logging.info(f"Converting {file_ext} document to PDF...")
            pdf_path = converter.convert_to_pdf(input_path, temp_dir)
            
            if not pdf_path or not os.path.exists(pdf_path):
                return {
                    "success": False,
                    "error": "Conversion failed",
                    "message": "The document could not be converted to PDF"
                }
            
            # Read the PDF file
            with open(pdf_path, 'rb') as pdf_file:
                pdf_data = pdf_file.read()
            
            logging.info(f"Conversion successful. PDF size: {len(pdf_data)} bytes")
            
            return {
                "success": True,
                "data": pdf_data,
                "filename": output_filename
            }
        
        finally:
            # Cleanup temp directory
            try:
                shutil.rmtree(temp_dir, ignore_errors=True)
            except Exception as e:
                logging.warning(f"Failed to cleanup temp directory: {e}")
    
    except Exception as e:
        logging.error(f"Error during conversion: {str(e)}", exc_info=True)
        return {
            "success": False,
            "error": "Conversion error",
            "details": str(e)
        }


async def convert_from_stream(file_data: bytes, filename: str) -> dict:
    """
    Convert a document from uploaded file data to PDF.
    
    Args:
        file_data: Binary file data
        filename: Original filename (used to determine format)
        
    Returns:
        dict with 'success', 'data' (PDF bytes), 'filename', or 'error' keys
    """
    try:
        temp_filename, output_filename = prepare_conversion_filenames(
            filename,
            unquote_url=False,
        )
        if len(file_data) > MAX_DOCUMENT_BYTES:
            raise ValueError("Document exceeds the 100 MiB conversion limit")
        converter = DocumentConverter()
        
        logging.info(f"Converting uploaded file: {output_filename} ({len(file_data)} bytes)")
        
        # Create temporary directory for processing
        temp_dir = tempfile.mkdtemp()
        
        try:
            # Save uploaded file
            input_path = os.path.join(temp_dir, temp_filename)
            with open(input_path, 'wb') as f:
                f.write(file_data)
            
            logging.info(f"Saved uploaded file to: {input_path}")
            
            # Check if file extension is supported
            file_ext = Path(input_path).suffix.lower()
            if not converter.is_supported_format(file_ext):
                return {
                    "success": False,
                    "error": "Unsupported file format",
                    "format": file_ext,
                    "supported_formats": converter.get_supported_formats()
                }
            
            # Convert to PDF
            logging.info(f"Converting {file_ext} document to PDF...")
            pdf_path = converter.convert_to_pdf(input_path, temp_dir)
            
            if not pdf_path or not os.path.exists(pdf_path):
                return {
                    "success": False,
                    "error": "Conversion failed",
                    "message": "The document could not be converted to PDF"
                }
            
            # Read the PDF file
            with open(pdf_path, 'rb') as pdf_file:
                pdf_data = pdf_file.read()
            
            logging.info(f"Conversion successful. PDF size: {len(pdf_data)} bytes")
            
            return {
                "success": True,
                "data": pdf_data,
                "filename": output_filename
            }
        
        finally:
            # Cleanup temp directory
            try:
                shutil.rmtree(temp_dir, ignore_errors=True)
            except Exception as e:
                logging.warning(f"Failed to cleanup temp directory: {e}")
    
    except Exception as e:
        logging.error(f"Error during conversion: {str(e)}", exc_info=True)
        return {
            "success": False,
            "error": "Conversion error",
            "details": str(e)
        }
