// Career ID forms fixture generator (scratch only). Drives the real Unity core at the commit named in the
// manifest to produce both career ID forms the cloud must handle end to end:
//   new   careers created exactly as CareerFlow.Create does for new careers: CareerIds.NewUuidV4() and
//         seed = CareerIds.UuidSeed(careerId) (the random bytes are pinned here so the fixture is reproducible);
//   reid  careers a Unity dev/beta build saved as "career-" + hex seed, re-identified by the real
//         CareerSaveStore.ReIdentifyLegacyCareers in a scratch store; each row carries the exact bytes the store wrote
//         for the slot or the Hall of Fame archive, and the legacy bytes it replaced.
// The backend checks that it accepts every new and re-identified career, refuses every legacy one with
// reason career_id_requires_reid, and that a re-identification changes nothing but careerId.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Text.Json;
using Elevenward.Core.Career;
using Elevenward.Core.Compat;
using Elevenward.Core.Model;
using Elevenward.Core.Tests.Career;

namespace FixtureGen
{
    public static class Program
    {
        static readonly List<string> Lines = new List<string>();
        static readonly Dictionary<string, long> CreationSeeds = new Dictionary<string, long>(); // careerId -> Create's seed
        static readonly DartDateTime Start = DartDateTime.Utc(2020, 1, 6, 12); // past: the cloud refuses future snapshots
        static DartDateTime Day(int n) => Start.AddDays(n);

        public static int Main(string[] args)
        {
            string output = args.Length > 0 ? args[0] : "unity-career-ids.jsonl.gz";

            // New careers: CareerFlow.Create (b331204) without a pinned seed.
            Emit("new", "new-striker-instant@30", null, Drive(NewCareer(1, Archetype.Poacher, Difficulty.Professional), 30, false), null);
            Emit("new", "new-defender-instant@75", null, Drive(NewCareer(2, Archetype.Stopper, Difficulty.Story), 75, false), null);
            Emit("new", "new-midfielder-retired", null, Drive(NewCareer(3, Archetype.Playmaker, Difficulty.WorldClass), 2400, true), null);

            // Legacy careers re-identified by the real store.
            var live = Drive(LegacyCareer(0x1a2b3c, Archetype.CompleteForward, Difficulty.Professional), 40, false);
            var other = Drive(LegacyCareer(0x7fffffff, Archetype.InvertedWinger, Difficulty.Story), 20, false);
            var retired = Drive(LegacyCareer(0x5eed, Archetype.CompleteForward, Difficulty.Professional), 2400, true);
            string root = Path.Combine(Path.GetTempPath(), "elw-l2g-reid-" + Guid.NewGuid().ToString("N"));
            try
            {
                var store = new CareerSaveStore(root, 5);
                store.Save(0, live);
                store.Save(2, other);
                store.Save(4, retired);   // a retired career in a slot (hidden at 2 visible slots) ...
                store.Archive(retired);   // ... and in the Hall of Fame gets one new id
                var legacyBytes = new Dictionary<string, string>
                {
                    [live.CareerId] = File.ReadAllText(store.SlotPath(0), Encoding.UTF8),
                    [other.CareerId] = File.ReadAllText(store.SlotPath(2), Encoding.UTF8),
                    [retired.CareerId] = File.ReadAllText(store.SlotPath(4), Encoding.UTF8),
                };
                var ids = new Queue<string>(new[] { Uuid(11), Uuid(12), Uuid(13) });
                var applied = new CareerSaveStore(root, 2).ReIdentifyLegacyCareers(() => ids.Dequeue());
                if (applied.Count != 3) throw new InvalidOperationException("expected 3 re-identified careers, got " + applied.Count);

                foreach (var (slot, legacy, name) in new[] { (0, live, "reid-slot-forward@40"), (2, other, "reid-slot-winger@20"),
                             (4, retired, "reid-slot-retired") })
                {
                    string bytes = File.ReadAllText(store.SlotPath(slot), Encoding.UTF8);
                    var snapshot = CareerSnapshot.Decode(bytes);
                    if (snapshot.CareerId != applied[legacy.CareerId]) throw new InvalidOperationException(name + ": id not applied");
                    Emit("reid", name, legacy.CareerId, snapshot, legacyBytes[legacy.CareerId], bytes);
                }
                string archiveFile = Directory.GetFiles(root, applied[retired.CareerId] + ".json", SearchOption.AllDirectories)
                    .Single(path => !path.Contains("reid-legacy"));
                string archiveBytes = File.ReadAllText(archiveFile, Encoding.UTF8);
                Emit("reid", "reid-archive-retired", retired.CareerId, CareerSnapshot.Decode(archiveBytes), retired.Encode(), archiveBytes);
                if (new CareerSaveStore(root, 5).ReIdentifyLegacyCareers(() => Uuid(99)).Count != 0)
                    throw new InvalidOperationException("a second re-identification changed something");
            }
            finally
            {
                try { Directory.Delete(root, true); } catch (IOException) { }
            }

            using (var file = File.Create(output))
            using (var gzip = new GZipStream(file, CompressionLevel.SmallestSize))
            using (var writer = new StreamWriter(gzip, new UTF8Encoding(false)))
            {
                foreach (var line in Lines) writer.Write(line + "\n");
            }
            Console.WriteLine("wrote " + Lines.Count + " fixtures to " + output);
            return 0;
        }

        /// <summary>A pinned stand-in for the device's random bytes: CareerIds.NewUuidV4 with a SplitMix-like fill.</summary>
        static string Uuid(int n) => CareerIds.NewUuidV4(count =>
        {
            var bytes = new byte[count];
            uint state = (uint)(0x9E3779B9u * (uint)n + 0x7F4A7C15u);
            for (int i = 0; i < count; i++)
            {
                state ^= state << 13; state ^= state >> 17; state ^= state << 5;
                bytes[i] = (byte)state;
            }
            return bytes;
        });

        static CareerSession NewCareer(int n, Archetype archetype, Difficulty difficulty)
        {
            // Exactly CareerFlow.Create (b331204) with seedOverride == null.
            string careerId = Uuid(n);
            long seed = CareerIds.UuidSeed(careerId);
            var session = new CareerSession(CareerTestData.Catalog, CareerTestData.World);
            session.Create(new CareerCreatorInput("Ada", "Okafor", archetype, "player_03", "england", "england-northstar-athletic",
                difficulty, CareerOrigins.Academy), seed, careerId, Start, CareerSnapshot.PerkRulesVersion);
            CreationSeeds[careerId] = session.Snapshot.Seed;
            return session;
        }

        static CareerSession LegacyCareer(long seed, Archetype archetype, Difficulty difficulty)
        {
            // CareerFlow.Create before UUIDv4 career IDs: "career-" + lowercase hex of the seed.
            var session = new CareerSession(CareerTestData.Catalog, CareerTestData.World);
            session.Create(new CareerCreatorInput("Ada", "Okafor", archetype, "player_03", "england", "england-northstar-athletic",
                difficulty, CareerOrigins.Academy), seed, "career-" + seed.ToString("x"), Start, CareerSnapshot.PerkRulesVersion);
            CreationSeeds[session.Snapshot.CareerId] = session.Snapshot.Seed;
            return session;
        }

        /// <summary>Instant weeks only (simulation), resolving events, offseasons and call-ups; retires when asked.</summary>
        static CareerSnapshot Drive(CareerSession session, int steps, bool retire)
        {
            for (int step = 1; step <= steps; step++)
            {
                var s = session.Snapshot;
                if (s.Retired) break;
                var now = Day(step);
                var pending = session.PendingEvent;
                if (pending != null)
                {
                    var choice = pending.Choices[step % pending.Choices.Count];
                    try { session.ResolveEvent(choice, now); }
                    catch (InvalidOperationException) { session.ResolveEvent(pending.Choices[0], now); }
                }
                else if (s.Phase == CareerPhase.Offseason)
                {
                    if (retire && (CareerLifecycle.CanChooseRetirement(s) || CareerLifecycle.MustRetire(s)))
                    {
                        session.Open(CareerLifecycle.RetireCareer(s, now));
                        break;
                    }
                    var choices = session.OffseasonOffers();
                    ContractOffer offer = choices.CanStay ? null : choices.Renewal ?? (choices.Offers.Count > 0 ? choices.Offers[0] : null);
                    session.CompleteOffseason(offer, now);
                }
                else if (session.HasCallUp)
                {
                    session.DecideCallUp(true, now);
                }
                else
                {
                    var choice = new WeeklyChoice(ModelEnums.PlayerAttributeValues[step % 8], (TrainingIntensity)(step % 3),
                        (SpotlightApproach)(step % 3));
                    session.AdvanceInstant(choice, null, now);
                }
            }
            if (retire && !session.Snapshot.Retired) throw new InvalidOperationException("did not retire in " + steps + " steps");
            return session.Snapshot;
        }

        static void Emit(string kind, string name, string legacyCareerId, CareerSnapshot snapshot, string legacyJson, string storedJson = null)
        {
            var row = new Dictionary<string, object>
            {
                ["kind"] = kind,
                ["name"] = name,
                ["careerId"] = snapshot.CareerId,
                ["legacyCareerId"] = legacyCareerId,
                // snapshot.seed is the evolving RNG state; creationSeed is the seed the career was created with.
                ["creationSeed"] = CreationSeeds[legacyCareerId ?? snapshot.CareerId],
                ["uuidSeed"] = kind == "new" ? CareerIds.UuidSeed(snapshot.CareerId) : (int?)null,
                ["rulesVersion"] = snapshot.RulesVersion,
                ["retired"] = snapshot.Retired,
                ["expectedLegacyScore"] = CareerLifecycle.CalculateLegacyVerdict(snapshot).Score,
                ["snapshotJson"] = storedJson ?? snapshot.Encode(),
                ["legacySnapshotJson"] = legacyJson,
            };
            Lines.Add(JsonSerializer.Serialize(row));
            Console.WriteLine(kind + " " + name + ": " + snapshot.CareerId + (legacyCareerId == null ? "" : " (was " + legacyCareerId + ")") +
                              ", rules " + snapshot.RulesVersion + ", season " + snapshot.Season + ", retired " + snapshot.Retired);
        }
    }
}
