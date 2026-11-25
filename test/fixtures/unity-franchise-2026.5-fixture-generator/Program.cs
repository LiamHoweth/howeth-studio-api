// Backend Franchise 2026.5 fixture generator (scratch only). Drives the real Unity core Franchise engine and save
// store to produce franchise.2026.5 (season systems) snapshots exactly as FranchiseSnapshot.Encode() writes them,
// plus the format-1 envelope FranchiseSaveStore writes on disk. A .5 save is a .4 save plus the `seasonSystems`
// object, added only by the explicit FranchiseEngine.EnableSeasonSystems opt-in.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Elevenward.Core.Franchise;
using Elevenward.Core.Model;
using Elevenward.Core.Squads;
using Elevenward.Core.World;

namespace FranchiseFiveFixtureGen
{
    public static class Program
    {
        static readonly List<string> Lines = new List<string>();
        static readonly WorldDefinition World = WorldGenerator.BuildLaunchWorld();
        // A well-formed pin for a managed save; the generator never claims it names a real release.
        static readonly FranchiseContentPin Pin = new FranchiseContentPin("2026.5.0",
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");

        static FranchiseSnapshot Reload(FranchiseSnapshot s) => FranchiseSnapshot.Decode(s.Encode());
        static FranchiseSnapshot Week(FranchiseEngine e, FranchiseSnapshot s) => Reload(e.AdvanceInstant(s).Snapshot);

        public static int Main(string[] args)
        {
            string output = args.Length > 0 ? args[0] : "unity-franchise-2026.5.jsonl.gz";
            var root = Path.Combine(Path.GetTempPath(), "elw-franchise5-gen-" + Guid.NewGuid().ToString("N"));
            try
            {
                var e = new FranchiseEngine(World);
                // The .4 base and its opt-in to .5 (same revision rules as the core: the opt-in is one guarded write).
                var four = e.CreateManaged(World.Clubs[5].Id, 7, "franchise-five-a", Pin);
                Emit("rules4-before-opt-in", four);
                var five = e.EnableSeasonSystems(four);
                Emit("rules5-activated", five);

                // Shortlist and events switched off (no pending event can exist while events are off).
                var market = World.Clubs.First(c => c.Id != five.ClubId && five.World.LeagueIdForClub(c.Id) != null).Id;
                var target = e.MarketSquad(five, market).Players[0].Id;
                var quiet = e.SetEventsEnabled(e.ToggleShortlist(five, target), false);
                Emit("rules5-shortlist-events-off", quiet);

                // A loan in, then mid-season with that loan and a pending event (the shape the handoff asks for).
                FranchiseLoanTerms terms = null;
                foreach (var club in five.World.LeagueParticipants[five.World.LeagueIdForClub(five.ClubId)].Where(c => c != five.ClubId))
                {
                    foreach (var p in e.MarketSquad(five, club).Players) { var t = e.LoanInTerms(five, club, p.Id); if (t.Available) { terms = t; break; } }
                    if (terms != null) break;
                }
                if (terms == null) throw new Exception("no loan-in terms");
                var loaned = e.LoanIn(five, terms.ClubId, terms.Player.Id, terms.RequiredSharePercent);
                Emit("rules5-loan-in", loaned);
                var pending = loaned;
                while (pending.SeasonSystems.PendingEvent == null && !pending.SeasonComplete) pending = Week(e, pending);
                if (pending.SeasonSystems.PendingEvent == null) throw new Exception("no pending event");
                Emit("rules5-loan-in-pending-event", pending);
                var definition = FranchiseEventCatalog.Find(pending.SeasonSystems.PendingEvent.EventId);
                var resolved = e.ResolveEvent(pending, pending.SeasonSystems.PendingEvent.EventId, definition.Choices[0].Id);
                Emit("rules5-event-resolved", resolved);

                // A loan out (the player's contract and progress wait in the loan row), two weeks on.
                var b = e.EnableSeasonSystems(e.CreateManaged(World.Clubs[12].Id, 4242, "franchise-five-b", Pin));
                var lendable = b.Lineup.Bench.Select(i => b.Squad.Players[i])
                    .First(p => p.Group != PositionGroup.Goalkeeper && b.Economy.ContractFor(p.Id).ExpiresAfterSeason > b.Season);
                var host = b.World.LeagueParticipants[b.World.LeagueIdForClub(b.ClubId)].First(c => c != b.ClubId);
                var lent = e.LoanOut(b, lendable.Id, host);
                lent = Week(e, Week(e, lent));
                Emit("rules5-loan-out-week3", lent);

                // A completed season and the next one (lastLedger, objectives met, loans returned).
                var season = Reload(lent);
                while (!season.SeasonComplete) season = Week(e, season);
                Emit("rules5-season-complete", season);
                var next = Reload(e.BeginNextSeason(season));
                Emit("rules5-season2", next);

                // A stored round trip through the save store (the exact envelope a device writes).
                var store = new FranchiseSaveStore(root);
                store.SaveBound(0, five, Pin, Guid.NewGuid().ToString("N"));
                var advanced = e.AdvanceInstant(five).Snapshot;
                store.SaveBound(0, advanced, Pin, Guid.NewGuid().ToString("N"), five.Id, five.Revision);
                var read = store.Read(0);
                if (read.Status != FranchiseReadStatus.Ready || read.Source != advanced.Encode()) throw new Exception("store round trip");
                Emit("rules5-week2-stored", advanced, File.ReadAllText(store.SlotPath(0), new UTF8Encoding(false)));
            }
            finally { if (Directory.Exists(root)) Directory.Delete(root, true); }

            using (var file = File.Create(output))
            using (var gzip = new GZipStream(file, CompressionLevel.SmallestSize))
            using (var writer = new StreamWriter(gzip, new UTF8Encoding(false)))
                foreach (var line in Lines) writer.Write(line + "\n");
            Console.WriteLine("wrote " + Lines.Count + " fixtures to " + output);
            return 0;
        }

        static string Sha(string value)
        {
            using (var sha = SHA256.Create())
            {
                var builder = new StringBuilder(64);
                foreach (var b in sha.ComputeHash(new UTF8Encoding(false).GetBytes(value))) builder.Append(b.ToString("x2"));
                return builder.ToString();
            }
        }

        static void Emit(string name, FranchiseSnapshot snapshot, string storedEnvelope = null)
        {
            var source = snapshot.Encode();
            if (FranchiseSnapshot.Decode(source).Encode() != source) throw new Exception("not canonical: " + name);
            var envelope = storedEnvelope ?? Elevenward.Core.Compat.DartJson.Encode(new Elevenward.Core.Compat.JsonMap
                { ["format"] = 1L, ["snapshot"] = source, ["sha256"] = Sha(source) });
            var pin = snapshot.ClubDevelopment?.ContentPin;
            var systems = snapshot.SeasonSystems;
            var row = new Dictionary<string, object>
            {
                ["name"] = name,
                ["id"] = snapshot.Id,
                ["rulesVersion"] = snapshot.RulesVersion,
                ["revision"] = snapshot.Revision,
                ["season"] = snapshot.Season,
                ["week"] = snapshot.Week,
                ["seasonComplete"] = snapshot.SeasonComplete,
                ["clubId"] = snapshot.ClubId,
                ["squadSize"] = snapshot.Squad.Players.Count,
                ["loansIn"] = systems?.LoansIn ?? 0,
                ["loansOut"] = systems?.LoansOut ?? 0,
                ["pendingEvent"] = systems?.PendingEvent != null,
                ["lastLedger"] = systems?.LastLedger != null,
                ["eventsEnabled"] = systems?.EventsEnabled,
                ["contentPin"] = pin == null ? null : new Dictionary<string, object>
                    { ["policyVersion"] = FranchiseContentPin.PolicyVersion, ["contentVersion"] = pin.ContentVersion, ["sourceSha256"] = pin.SourceSha256 },
                ["sha256"] = Sha(source),
                ["bytes"] = new UTF8Encoding(false).GetByteCount(source),
                ["source"] = source,
                ["envelope"] = envelope
            };
            Lines.Add(JsonSerializer.Serialize(row));
            Console.WriteLine(name + " " + snapshot.RulesVersion + " rev " + snapshot.Revision + " week " + snapshot.Week + " bytes " + row["bytes"]);
        }
    }
}
