# ADR-0028: Rotating an open channel's key makes a new channel and deletes the old key's copies

Status: accepted (2026-12-13). Amends [ADR-0027](0027-scoped-devices.md).

## Context

A device paired to one channel (ADR-0027) holds that channel's identity. Signing it out ends its
session but can't take the key back, and the server still stores everything that key opens:
the notes, their earlier versions, previews and attachments. The owner wants to cut such a device
off for good, for example when leaving a job.

## Options

1. **Re-key in place**: keep the channel id, give it a new identity, re-encrypt every row. The
   Worker would need a new write that swaps a channel's key and many note bodies together, and
   devices mid-sync would see notes sealed to a key they don't have yet.
2. **A new channel, built from writes that exist.** Create a channel with the same name and a new
   identity, move every note into it (a move already re-encrypts the body, previews and
   attachments), then delete the old one. Chosen: the Worker needs only a purge on delete.

## Decision

**_Rotate key…_ in an open channel's options, on a device with the open key:**

1. Signs out every paired device whose scope includes the channel. This goes first, so they
   don't see the move even if it stops halfway.
2. Creates a new open channel with the same name and a new hybrid identity, wrapped to the open
   key like any other.
3. Moves every live note into it with `purgeHistory`, so no earlier version sealed to the old key
   stays. Attachments are re-uploaded, encrypted to the new channel.
4. Deletes the old channel with `DELETE /channels/:id?purge=1`: the Worker also deletes the
   versions stored under that channel (deleted notes' last bodies, and notes that moved out
   earlier) and its attachment rows and R2 blobs, and signs out any device or pending pairing
   still scoped to it. The delete happens only if the channel has no live note left, so a note
   written into it mid-rotation stops the delete rather than being lost; R2 blobs go last.

The device keeps the channel hidden or picked for writing if the old one was. The CLI and
other devices see a channel deleted and one created, with the same notes. Locked channels don't
rotate here: changing the passphrase re-wraps their key, and no device is paired to them.

## Consequences

- After a rotation, the old key opens nothing the server stores except the old channel's row
  (its sealed name, the same name as the new channel's). What a device already read and kept, it
  still has.
- The channel's id changes. Note ids don't, so questions and their answers stay valid.
- Each note's history is gone, by design.
- It needs the network and the time to re-encrypt every note and file in the channel. If it
  stops partway, the old channel keeps the notes it didn't move and isn't deleted; running it
  again on the old channel moves the rest into another new channel with the same name.
- Deleting a channel without `purge` is unchanged: its history stays (ADR-0002's cleanup is still
  open for that case).
