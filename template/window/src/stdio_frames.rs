use std::io::{self, Read, Write};

pub const KIND_HEAD: u8 = 1;
pub const KIND_DATA: u8 = 2;
pub const KIND_END: u8 = 3;
pub const MAX_HEAD: usize = 64 * 1024;
pub const MAX_DATA: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub req_id: u32,
    pub kind: u8,
    pub payload: Vec<u8>,
}

pub fn write_frame<W: Write>(writer: &mut W, req_id: u32, kind: u8, payload: &[u8]) -> io::Result<()> {
    let len = u32::try_from(payload.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "frame payload too large"))?;
    let mut hdr = [0u8; 9];
    hdr[0..4].copy_from_slice(&req_id.to_be_bytes());
    hdr[4] = kind;
    hdr[5..9].copy_from_slice(&len.to_be_bytes());
    writer.write_all(&hdr)?;
    if !payload.is_empty() {
        writer.write_all(payload)?;
    }
    Ok(())
}

pub fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Frame>> {
    let mut hdr = [0u8; 9];
    match reader.read(&mut hdr[..1])? {
        0 => return Ok(None),
        _ => {}
    }
    reader.read_exact(&mut hdr[1..])?;
    let req_id = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
    let kind = hdr[4];
    let len = u32::from_be_bytes([hdr[5], hdr[6], hdr[7], hdr[8]]) as usize;
    match kind {
        KIND_HEAD => {
            if len == 0 || len > MAX_HEAD {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("invalid head frame length: {len}"),
                ));
            }
        }
        KIND_DATA => {
            if len > MAX_DATA {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("data frame exceeds 256 KiB limit: {len}"),
                ));
            }
        }
        KIND_END => {
            if len != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("end frame must have length 0, got {len}"),
                ));
            }
        }
        other => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unknown frame kind: {other}"),
            ));
        }
    }
    let mut payload = vec![0u8; len];
    if len > 0 {
        reader.read_exact(&mut payload)?;
    }
    Ok(Some(Frame {
        req_id,
        kind,
        payload,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn roundtrips_head_data_end_frames() {
        let mut buf = Vec::new();
        let head = br#"{"status":200,"headers":{}}"#;
        let data = b"hello world";
        write_frame(&mut buf, 7, KIND_HEAD, head).unwrap();
        write_frame(&mut buf, 7, KIND_DATA, data).unwrap();
        write_frame(&mut buf, 7, KIND_END, &[]).unwrap();

        let mut cur = Cursor::new(buf);
        assert_eq!(
            read_frame(&mut cur).unwrap().unwrap(),
            Frame {
                req_id: 7,
                kind: KIND_HEAD,
                payload: head.to_vec(),
            }
        );
        assert_eq!(
            read_frame(&mut cur).unwrap().unwrap(),
            Frame {
                req_id: 7,
                kind: KIND_DATA,
                payload: data.to_vec(),
            }
        );
        assert_eq!(
            read_frame(&mut cur).unwrap().unwrap(),
            Frame {
                req_id: 7,
                kind: KIND_END,
                payload: Vec::new(),
            }
        );
        assert!(read_frame(&mut cur).unwrap().is_none());
    }

    #[test]
    fn rejects_bad_kind_and_truncated_header() {
        let mut bad_kind = Vec::new();
        write_frame(&mut bad_kind, 1, 9, &[]).unwrap();
        assert!(read_frame(&mut Cursor::new(bad_kind)).is_err());

        let trunc = vec![0u8, 0, 0, 1, 1];
        assert!(read_frame(&mut Cursor::new(trunc)).is_err());
    }

    #[test]
    fn rejects_oversized_data_and_nonzero_end() {
        let mut hdr = [0u8; 9];
        hdr[0..4].copy_from_slice(&1u32.to_be_bytes());
        hdr[4] = KIND_DATA;
        hdr[5..9].copy_from_slice(&((MAX_DATA as u32) + 1).to_be_bytes());
        assert!(read_frame(&mut Cursor::new(hdr.to_vec())).is_err());

        let mut bad_end = Vec::new();
        write_frame(&mut bad_end, 1, KIND_END, b"x").unwrap();
        assert!(read_frame(&mut Cursor::new(bad_end)).is_err());
    }
}
