package asef;

import java.util.UUID;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;

@SpringBootApplication
public class Reservation {}

@RestController
class BookingController {
    final String token = UUID.randomUUID().toString();
    private final JdbcTemplate db;

    BookingController(JdbcTemplate db) {
        this.db = db;
    }

    String session() { return token; }

    @PostMapping("/booking/{owner}")
    @Transactional
    public ResponseEntity<Void> book(@PathVariable String owner,
            @RequestHeader(name = "Authorization", defaultValue = "") String authorization) {
        if (!authorization.equals("Bearer " + token)) return ResponseEntity.status(401).build();
        if (!owner.equals("buyer")) return ResponseEntity.status(403).build();
        int changed = db.update("UPDATE asef_booking SET reserved=true WHERE owner=? AND reserved=false", owner);
        return ResponseEntity.status(changed == 1 ? 201 : 409).build();
    }
}
