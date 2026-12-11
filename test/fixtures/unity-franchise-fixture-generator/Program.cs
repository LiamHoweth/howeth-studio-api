// Backend Franchise storage fixture generator (scratch only). Drives the real Unity core Franchise engine and save
// store (Runtime/Franchise~) to produce franchise.2026.1-.4 snapshots exactly as FranchiseSnapshot.Encode() writes
// them, plus the format-1 envelope FranchiseSaveStore writes on disk, so the backend validator and checksum are
// checked against the producer's own bytes.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Elevenward.Core.Franchise;
using Elevenward.Core.World;

namespace FranchiseFixtureGen
{
    public static class Program
    {
        static readonly List<string> Lines = new List<string>();
        static readonly WorldDefinition World = WorldGenerator.BuildLaunchWorld();
        // A well-formed pin for a .4 save; the generator never claims it names a real release.
        static readonly FranchiseContentPin Pin = new FranchiseContentPin("2026.5.0",
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");

        public static int Main(string[] args)
        {
            string output = args.Length > 0 ? args[0] : "unity-franchise-2026.1-2026.4.jsonl.gz";
            var root = Path.Combine(Path.GetTempPath(), "elw-franchise-gen-" + Guid.NewGuid().ToString("N"));
            try
            {
                var engine = new FranchiseEngine(World);
                // .1: new save, then a few instant weeks and a tactics change.
                var club = World.Clubs[3].Id;
                var one = engine.Create(club, 20261101, "franchise-one");
                Emit("rules1-created", one);
                for (var i = 0; i < 4; i++) one = engine.AdvanceInstant(one).Snapshot;
                one = engine.SetTactics(one, new FranchiseTactics(FranchiseMentality.Attacking, FranchisePress.High));
                Emit("rules1-week5", one);
                // .1 multi-season: complete a season and roll over (history + world season 2).
                var season = engine.Create(World.Clubs[10].Id, 77, "franchise-seasons");
                while (!season.SeasonComplete) season = engine.AdvanceInstant(season).Snapshot;
                Emit("rules1-season-complete", season);
                season = engine.BeginNextSeason(season);
                season = engine.AdvanceInstant(season).Snapshot;
                Emit("rules1-season2-week2", season);
                // .2: discipline enabled after creation.
                var two = engine.EnableDiscipline(engine.Create(World.Clubs[20].Id, 4242, "franchise-two"));
                for (var i = 0; i < 3; i++) two = engine.AdvanceInstant(two).Snapshot;
                Emit("rules2-week4", two);
                // .3: economy on top of discipline.
                var three = engine.EnableEconomy(engine.EnableDiscipline(engine.Create(World.Clubs[0].Id, 7, "franchise-three")));
                Emit("rules3-activated", three);
                three = engine.AdvanceInstant(three).Snapshot;
                Emit("rules3-week2", three);
                // .4: club development with an explicit content pin, then a stored round trip through the save store.
                var four = engine.EnableClubDevelopment(engine.EnableEconomy(engine.EnableDiscipline(
                    engine.Create(World.Clubs[0].Id, 7, "franchise-four"))), Pin);
                Emit("rules4-activated", four);
                var store = new FranchiseSaveStore(root);
                store.SaveBound(0, four, Pin, Guid.NewGuid().ToString("N"));
                var advanced = engine.AdvanceInstant(four).Snapshot;
                store.SaveBound(0, advanced, Pin, Guid.NewGuid().ToString("N"), four.Id, four.Revision);
                var read = store.Read(0);
                if (read.Status != FranchiseReadStatus.Ready || read.Source != advanced.Encode()) throw new Exception("store round trip");
                Emit("rules4-week2-stored", advanced, File.ReadAllText(store.SlotPath(0), new UTF8Encoding(false)));
                // .4 without a pin (EnableClubDevelopment(s) with no verified pin).
                var unpinned = engine.EnableClubDevelopment(three);
                Emit("rules4-unpinned", unpinned);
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
                ["contentPin"] = pin == null ? null : new Dictionary<string, object>
                    { ["policyVersion"] = FranchiseContentPin.PolicyVersion, ["contentVersion"] = pin.ContentVersion, ["sourceSha256"] = pin.SourceSha256 },
                ["sha256"] = Sha(source),
                ["bytes"] = new UTF8Encoding(false).GetByteCount(source),
                ["source"] = source,
                ["envelope"] = envelope
            };
            Lines.Add(JsonSerializer.Serialize(row));
            Console.WriteLine(name + " " + snapshot.RulesVersion + " rev " + snapshot.Revision + " bytes " + row["bytes"]);
        }
    }
}
